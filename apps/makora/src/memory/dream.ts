// A dream: an asynchronous job, as in Anthropic's Dreams API, that turns a project's recent work into memory. Starting
// one records it as pending and returns; a detached worker runs it to completed, failed or canceled. Two kinds: a
// consolidation relates the claims sessions saved to older ones (dream-consolidate.ts), and a sweep reads transcripts
// with the analyzer and the organizer (dream-sweep.ts).
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ConsolidateWork, consolidateDream } from "./dream-consolidate.ts";
import { type SweepWork, sweepDream } from "./dream-sweep.ts";
import type { LabelUsage } from "./dreamer.ts";
import type { EmbedConfig } from "./embed.ts";
import type { Project } from "./project.ts";
import { embedPending } from "./search.ts";
import type { MemoryStore } from "./store.ts";

/** Where a dream is in its life. */
export type DreamStatus = "pending" | "running" | "completed" | "failed" | "canceled";

/** What a dream does: relate saved claims, or read transcripts. */
export type DreamKind = "consolidate" | "sweep";

/** A dream as `dreams` holds it. */
export interface DreamRow {
	readonly id: number;
	readonly status: DreamStatus;
	readonly kind: DreamKind;
	/** The dreamer a consolidation runs with. */
	readonly model: string | null;
	readonly project: string;
	readonly cwd: string;
	readonly sessions: string;
	readonly budget_usd: number;
	readonly cost_usd: number;
	readonly input_tokens: number;
	readonly output_tokens: number;
	readonly report: string | null;
	readonly error: string | null;
	readonly created_at: number;
	readonly started_at: number | null;
	readonly ended_at: number | null;
}

/** What starting a dream came to. */
export type DreamStart =
	| { readonly kind: "started"; readonly id: number }
	| { readonly kind: "busy"; readonly id: number | undefined };

/** What the kind of dream being run needs: its models. */
export type DreamWork = SweepWork | ConsolidateWork;

/** What a dream's worker needs besides the store. */
export interface DreamDeps {
	readonly home: string;
	readonly sessionsDir: string;
	readonly work: DreamWork;
	/** Embeds new episodes and claims; without it, or when Ollama is down, search uses words. */
	readonly embed: EmbedConfig | undefined;
	readonly log: (line: string) => void;
	/** Runs after the dream applied its changes, such as rendering the wiki; its failure is noted in the report. */
	readonly afterApply?: () => Promise<string | undefined>;
	readonly now?: () => number;
}

/** A running dream as its kind's phases see it. */
export interface DreamRun {
	readonly store: MemoryStore;
	readonly dream: DreamRow;
	readonly deps: DreamDeps;
	now(): number;
	/** Throw when the dream was asked to stop, else log `what` as the step it takes next. */
	step(what: string): void;
	/** Count one model call against the budget; throws when it pushes the dream over. */
	spend(usage: LabelUsage): void;
	/** Record the dream ended as `status`, with what it spent. */
	finish(status: DreamStatus, fields: { readonly report?: string; readonly error?: string }): void;
}

/**
 * Record a pending dream of `kind` for `project`, unless one is running. A dream left `running` or `pending` with no
 * worker holding the lock (the machine slept, the process died) is marked failed first.
 */
export function startDream(
	store: MemoryStore,
	home: string,
	request: {
		readonly project: Project;
		readonly cwd: string;
		readonly budgetUsd: number;
		readonly kind: DreamKind;
		/** The dreamer a consolidation runs with, as `memory.dreamModel` names it. */
		readonly model?: string;
	},
	now = Date.now(),
): DreamStart {
	const lock = takeDreamLock(home);
	if (lock === undefined) return { kind: "busy", id: activeDream(store)?.id };
	try {
		store.db
			.prepare(
				"UPDATE dreams SET status = 'failed', error = 'its worker stopped before it finished', ended_at = ? WHERE status IN ('pending', 'running')",
			)
			.run(now);
		store.db
			.prepare("INSERT INTO projects (id, name) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name")
			.run(request.project.id, request.project.name);
		const row = store.db
			.prepare(
				"INSERT INTO dreams (status, kind, model, project, cwd, budget_usd, created_at) VALUES ('pending', ?, ?, ?, ?, ?, ?) RETURNING id",
			)
			.get(request.kind, request.model ?? null, request.project.id, request.cwd, request.budgetUsd, now) as {
			id: number;
		};
		return { kind: "started", id: row.id };
	} finally {
		lock.release();
	}
}

/** Start the detached process that runs dream `id`; its output goes to `<home>/memory/dreams/<id>.log`. */
export function spawnDreamWorker(home: string, id: number, fake: boolean): string {
	const dir = join(home, "memory", "dreams");
	mkdirSync(dir, { recursive: true });
	const logFile = join(dir, `${id}.log`);
	const out = openSync(logFile, "a");
	// The same node and loader flags as this process, so a source checkout's worker resolves the workspace too.
	const child = spawn(
		process.execPath,
		[...process.execArgv, process.argv[1]!, "dream-worker", String(id), ...(fake ? ["--fake"] : [])],
		{ detached: true, stdio: ["ignore", out, out], env: { ...process.env, MAKORA_HOME: home } },
	);
	child.unref();
	return logFile;
}

/** Dream `id`, or the newest dream. */
export function dreamRow(store: MemoryStore, id?: number): DreamRow | undefined {
	const row =
		id === undefined
			? store.db.prepare("SELECT * FROM dreams ORDER BY id DESC LIMIT 1").get()
			: store.db.prepare("SELECT * FROM dreams WHERE id = ?").get(id);
	return row as DreamRow | undefined;
}

/** Ask dream `id` to stop: a pending one is canceled now, a running one at its worker's next step. */
export function cancelDream(store: MemoryStore, id: number, now = Date.now()): DreamRow | undefined {
	store.db
		.prepare("UPDATE dreams SET status = 'canceled', ended_at = ? WHERE id = ? AND status = 'pending'")
		.run(now, id);
	store.db.prepare("UPDATE dreams SET cancel_requested = 1 WHERE id = ? AND status = 'running'").run(id);
	return dreamRow(store, id);
}

class Canceled extends Error {}

/** Run dream `id` to its end with `deps.work`, which the worker chose by the dream's kind. Never throws for the dream's own failures. */
export async function runDream(store: MemoryStore, id: number, deps: DreamDeps): Promise<DreamStatus> {
	const now = deps.now ?? Date.now;
	const lock = takeDreamLock(deps.home);
	if (lock === undefined) {
		finish(store, id, "failed", { error: "another dream is running" }, now());
		return "failed";
	}
	const usage = { cost: 0, input: 0, output: 0 };
	try {
		const dream = dreamRow(store, id);
		if (dream?.status !== "pending") return dream?.status ?? "failed";
		store.db
			.prepare("UPDATE dreams SET status = 'running', pid = ?, started_at = ? WHERE id = ?")
			.run(process.pid, now(), id);
		const run = dreamRun(store, dream, deps, usage);
		const status =
			deps.work.kind === "sweep" ? await sweepDream(run, deps.work) : await consolidateDream(run, deps.work);
		// Completed means the next dream may start: what follows only makes memory searchable and readable, and SQLite
		// orders its writes with the next dream's.
		lock.release();
		if (status === "completed") await afterDream(store, id, deps);
		return status;
	} catch (error) {
		const status = error instanceof Canceled ? "canceled" : "failed";
		finish(store, id, status, status === "failed" ? { error: describe(error) } : {}, now(), usage);
		return status;
	} finally {
		lock.release();
	}
}

function dreamRun(
	store: MemoryStore,
	dream: DreamRow,
	deps: DreamDeps,
	usage: { cost: number; input: number; output: number },
): DreamRun {
	const now = deps.now ?? Date.now;
	return {
		store,
		dream,
		deps,
		now,
		step(what) {
			const row = store.db.prepare("SELECT cancel_requested FROM dreams WHERE id = ?").get(dream.id) as {
				cancel_requested: number;
			};
			if (row.cancel_requested === 1) throw new Canceled();
			deps.log(`dream ${dream.id}: ${what}`);
		},
		spend(call) {
			usage.cost += call.cost;
			usage.input += call.input;
			usage.output += call.output;
			store.db
				.prepare("UPDATE dreams SET cost_usd = ?, input_tokens = ?, output_tokens = ? WHERE id = ?")
				.run(usage.cost, usage.input, usage.output, dream.id);
			if (usage.cost > dream.budget_usd)
				throw new Error(`spent $${usage.cost.toFixed(2)}, over the budget $${dream.budget_usd.toFixed(2)}`);
		},
		finish: (status, fields) => finish(store, dream.id, status, fields, now(), usage),
	};
}

// After a completed dream: the memory is already right, and these only make it searchable and readable.
async function afterDream(store: MemoryStore, id: number, deps: DreamDeps): Promise<void> {
	const after: string[] = [];
	if (deps.embed !== undefined) {
		deps.log(`dream ${id}: embedding`);
		for (;;) {
			const result = await embedPending(store, deps.embed, 200);
			if (result.note !== undefined) after.push(`Not embedded: ${result.note}.`);
			if (result.embedded === 0 || result.note !== undefined) break;
		}
	}
	const rendered = await deps
		.afterApply?.()
		.catch((error: unknown) => `The wiki was not rendered: ${describe(error)}`);
	if (rendered !== undefined) after.push(rendered);
	if (after.length > 0)
		store.db.prepare("UPDATE dreams SET report = report || ? WHERE id = ?").run(`\n${after.join("\n")}`, id);
}

/** The dream holding the lock now, if one is running or waiting to. */
function activeDream(store: MemoryStore): DreamRow | undefined {
	return store.db
		.prepare("SELECT * FROM dreams WHERE status IN ('pending', 'running') ORDER BY id DESC LIMIT 1")
		.get() as DreamRow | undefined;
}

function finish(
	store: MemoryStore,
	id: number,
	status: DreamStatus,
	fields: { readonly report?: string; readonly error?: string },
	now: number,
	usage?: { readonly cost: number; readonly input: number; readonly output: number },
): void {
	store.db
		.prepare(
			`UPDATE dreams SET status = ?, report = coalesce(?, report), error = ?, ended_at = ?,
			cost_usd = coalesce(?, cost_usd), input_tokens = coalesce(?, input_tokens), output_tokens = coalesce(?, output_tokens)
			WHERE id = ?`,
		)
		.run(
			status,
			fields.report ?? null,
			fields.error ?? null,
			now,
			usage?.cost ?? null,
			usage?.input ?? null,
			usage?.output ?? null,
			id,
		);
}

/** Take the dream lock: an exclusive SQLite lock on `<home>/memory/dream.lock`, dropped by the OS when the process ends. */
function takeDreamLock(home: string): { release(): void } | undefined {
	const dir = join(home, "memory");
	mkdirSync(dir, { recursive: true });
	const db = new DatabaseSync(join(dir, "dream.lock"), { timeout: 0 });
	try {
		db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
	} catch {
		db.close();
		return undefined;
	}
	return {
		release: () => {
			if (db.isOpen) db.close();
		},
	};
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
