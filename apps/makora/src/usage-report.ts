// The session report: what one stored session did (turns, cells, subagents, tokens and cost, guards and jobs), read
// offline from a snapshot of its `session.sqlite` and shown as text or as `makora.session-report/1` JSON.
import { existsSync, statSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryRecord, JsonObject, Storage } from "@earendil-works/pi-durable";
import { pythonDetails } from "./repl/details.ts";
import { readSessionSnapshot, scanAll } from "./session-snapshot.ts";
import { type SessionMeta, sessionDatabase } from "./sessions.ts";

/** Tokens and cost of one model or tool; `costUsd` is null when no provider reported a cost for its tokens. */
export type UsageRow = {
	readonly name: string;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly costUsd: number | null;
};

/**
 * One session's report. A null stands for a number the session did not keep, and a null cost for one no provider
 * reported; neither is ever written as 0.
 */
export type SessionReport = {
	readonly schema: "makora.session-report/1";
	readonly session: {
		readonly id: string;
		readonly title: string | null;
		readonly cwd: string;
		readonly createdAt: string;
		readonly updatedAt: string;
		/** `session.sqlite` and its write-ahead log; null when the session never opened its database. */
		readonly fileBytes: number | null;
	};
	readonly turns: {
		readonly userInputs: number;
		readonly firstAt: string | null;
		readonly lastAt: string | null;
		readonly wallMs: number | null;
	};
	readonly cells: {
		readonly count: number;
		readonly failed: number;
		readonly interrupted: number;
		/** Nested calls by helper name, as cells listed them. */
		readonly calls: Readonly<Record<string, number>>;
		/** Calls a cell counted past the ones it lists, so their names are not kept. */
		readonly unlistedCalls: number;
	};
	readonly subagents: {
		readonly count: number;
		readonly queued: number;
		readonly running: number;
		readonly done: number;
		/** Stopped children by stop reason. */
		readonly stopped: Readonly<Record<string, number>>;
		readonly merged: number;
		readonly removed: number;
		readonly maxDepth: number | null;
	};
	readonly usage: {
		readonly models: readonly UsageRow[];
		readonly tools: readonly UsageRow[];
		/** Null when the session recorded no usage. `costComplete` is false when some row's cost is unknown. */
		readonly total: (Omit<UsageRow, "name"> & { readonly costComplete: boolean }) | null;
	};
	/** Null when no cell recorded its guards. */
	readonly guards: {
		readonly cells: number;
		readonly secretsMasked: number;
		readonly lokiRefused: number;
		readonly lokiNotes: number;
	} | null;
	/** Null when no cell recorded its jobs. */
	readonly jobs: { readonly cells: number; readonly ids: readonly string[] } | null;
};

/** The report of stored session `meta`, read from a snapshot: a session open in another makora is read as it stands. */
export async function sessionReport(sessionsDir: string, meta: SessionMeta): Promise<SessionReport> {
	const file = sessionDatabase(sessionsDir, meta.id);
	const stored = existsSync(file);
	const tally = stored ? await readSessionSnapshot(file, readTally) : emptyTally();
	return {
		schema: "makora.session-report/1",
		session: {
			id: meta.id,
			title: meta.title ?? null,
			cwd: meta.cwd,
			createdAt: new Date(meta.createdAt).toISOString(),
			updatedAt: new Date(meta.updatedAt).toISOString(),
			fileBytes: stored ? fileBytes(file) : null,
		},
		turns: turnsOf(tally),
		cells: tally.cells,
		subagents: { ...tally.subagents, maxDepth: tally.maxDepth ?? null },
		usage: usageOf(tally),
		guards: tally.guards,
		jobs: tally.jobCells === 0 ? null : { cells: tally.jobCells, ids: [...tally.jobIds] },
	};
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What walking the session's conversations adds up. */
type Tally = {
	userInputs: number;
	times: number[];
	cells: Mutable<Omit<SessionReport["cells"], "calls">> & { calls: Record<string, number> };
	subagents: Mutable<Omit<SessionReport["subagents"], "stopped" | "maxDepth">> & { stopped: Record<string, number> };
	maxDepth: number | undefined;
	models: Map<string, Mutable<UsageRow>>;
	tools: Map<string, Mutable<UsageRow>>;
	guards: Mutable<NonNullable<SessionReport["guards"]>> | null;
	jobCells: number;
	jobIds: Set<string>;
};

function turnsOf(tally: Tally): SessionReport["turns"] {
	if (tally.times.length === 0) return { userInputs: tally.userInputs, firstAt: null, lastAt: null, wallMs: null };
	// A loop, not a spread: a long session has more times than a call takes arguments.
	const first = tally.times.reduce((low, time) => Math.min(low, time));
	const last = tally.times.reduce((high, time) => Math.max(high, time));
	return {
		userInputs: tally.userInputs,
		firstAt: new Date(first).toISOString(),
		lastAt: new Date(last).toISOString(),
		wallMs: last - first,
	};
}

function emptyTally(): Tally {
	return {
		userInputs: 0,
		times: [],
		cells: { count: 0, failed: 0, interrupted: 0, calls: {}, unlistedCalls: 0 },
		subagents: { count: 0, queued: 0, running: 0, done: 0, stopped: {}, merged: 0, removed: 0 },
		maxDepth: undefined,
		models: new Map(),
		tools: new Map(),
		guards: null,
		jobCells: 0,
		jobIds: new Set(),
	};
}

async function readTally(storage: Storage): Promise<Tally> {
	const tally = emptyTally();
	const context = BACKGROUND_CONTEXT;
	for (const conversation of await scanAll((cursor) => storage.scanConversations({}, 100, cursor, context))) {
		const entries = await scanAll((cursor) =>
			storage.scanEntries({ conversationId: conversation.id, order: "ascending" }, 500, cursor, context),
		);
		// A fork sees its parent's entries too; each entry is counted in the conversation that wrote it.
		for (const entry of entries) {
			if (entry.conversationId === conversation.id) countEntry(tally, entry, conversation.owner === undefined);
		}
		const usage = await currentDocument(storage, conversation.id, "pi.usage");
		if (usage !== undefined) countUsage(tally, usage);
		const agents = await currentDocument(storage, conversation.id, "makora.agents");
		if (agents !== undefined) countAgents(tally, agents);
	}
	return tally;
}

async function currentDocument(
	storage: Storage,
	conversationId: ConversationId,
	kind: string,
): Promise<JsonObject | undefined> {
	const context = BACKGROUND_CONTEXT;
	const record = await storage.findDocument(
		{ kind, scope: { kind: "conversation", conversationId } },
		"current",
		context,
	);
	return record === undefined ? undefined : (await storage.document(record.id, "current", context))?.value;
}

// Only conversations nobody spawned (the root and its forks) take the user's inputs; a subagent's are its task.
function countEntry(tally: Tally, entry: EntryRecord, userFacing: boolean): void {
	if (entry.kind === "pi.user" && userFacing) tally.userInputs++;
	for (const message of entry.model ?? []) {
		tally.times.push(message.timestamp);
		if (message.role === "toolResult" && message.toolName === "python") countCell(tally, message);
	}
}

function countCell(tally: Tally, message: ToolResultMessage): void {
	const { cells } = tally;
	cells.count++;
	const details = pythonDetails(message.details);
	// A result without details is a call a restart or an abort cut off before its kernel took it.
	if (details === undefined || details.interrupted === true) cells.interrupted++;
	else if (message.isError) cells.failed++;
	for (const call of details?.calls ?? []) cells.calls[call.name] = (cells.calls[call.name] ?? 0) + 1;
	cells.unlistedCalls += details?.moreCalls ?? 0;
	countGuardsAndJobs(tally, message.details);
}

// `guards` and `jobs` are optional fields newer kernels add to a cell's details: stored data from any makora version,
// so each is checked before it counts.
function countGuardsAndJobs(tally: Tally, details: unknown): void {
	if (!isObject(details)) return;
	const { guards, jobs } = details;
	if (isObject(guards)) {
		tally.guards ??= { cells: 0, secretsMasked: 0, lokiRefused: 0, lokiNotes: 0 };
		tally.guards.cells++;
		tally.guards.secretsMasked += count(guards.secretsMasked);
		tally.guards.lokiRefused += count(guards.lokiRefused);
		tally.guards.lokiNotes += count(guards.lokiNotes);
	}
	if (Array.isArray(jobs)) {
		tally.jobCells++;
		for (const id of jobs) if (typeof id === "string" || typeof id === "number") tally.jobIds.add(String(id));
	}
}

// `pi.usage` is stored data: `models` and `tools` map a name to Durable's usage totals.
function countUsage(tally: Tally, usage: JsonObject): void {
	for (const [bucket, rows] of [
		[usage.models, tally.models],
		[usage.tools, tally.tools],
	] as const) {
		if (!isObject(bucket)) continue;
		for (const [name, value] of Object.entries(bucket)) {
			if (!isObject(value)) continue;
			const row = rows.get(name) ?? { name, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
			row.input += count(value.input);
			row.output += count(value.output);
			row.cacheRead += count(value.cacheRead);
			row.cacheWrite += count(value.cacheWrite);
			row.costUsd = (row.costUsd ?? 0) + (isObject(value.cost) ? count(value.cost.total) : 0);
			rows.set(name, row);
		}
	}
}

// `makora.agents` is stored data: each record's `depth` and `state` are checked before they count.
function countAgents(tally: Tally, agents: JsonObject): void {
	if (!isObject(agents.agents)) return;
	const { subagents } = tally;
	for (const record of Object.values(agents.agents)) {
		if (!isObject(record) || !isObject(record.state)) continue;
		subagents.count++;
		if (typeof record.depth === "number") tally.maxDepth = Math.max(tally.maxDepth ?? 0, record.depth);
		countState(subagents, record.state);
	}
}

const COUNTED_STATES = new Set(["queued", "running", "done", "merged", "removed"] as const);

function countState(subagents: Tally["subagents"], state: Readonly<Record<string, unknown>>): void {
	const { kind, reason } = state;
	if (kind === "stopped") {
		const why = typeof reason === "string" ? reason : "unknown";
		subagents.stopped[why] = (subagents.stopped[why] ?? 0) + 1;
		return;
	}
	const counted = [...COUNTED_STATES].find((each) => each === kind);
	if (counted !== undefined) subagents[counted]++;
}

// Providers without pricing report a cost of 0 for tokens they did bill; such a cost is unknown, not free.
function usageOf(tally: Tally): SessionReport["usage"] {
	const finish = (rows: Map<string, Mutable<UsageRow>>): UsageRow[] =>
		[...rows.values()]
			.map((row) => (row.costUsd === 0 && tokens(row) > 0 ? { ...row, costUsd: null } : row))
			.sort((left, right) => left.name.localeCompare(right.name));
	const models = finish(tally.models);
	const tools = finish(tally.tools);
	const rows = [...models, ...tools];
	if (rows.length === 0) return { models, tools, total: null };
	const known = rows.filter((row) => row.costUsd !== null);
	const sum = (pick: (row: UsageRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
	return {
		models,
		tools,
		total: {
			input: sum((row) => row.input),
			output: sum((row) => row.output),
			cacheRead: sum((row) => row.cacheRead),
			cacheWrite: sum((row) => row.cacheWrite),
			costUsd: known.length === 0 ? null : known.reduce((total, row) => total + (row.costUsd ?? 0), 0),
			costComplete: known.length === rows.length,
		},
	};
}

function tokens(row: Omit<UsageRow, "name">): number {
	return row.input + row.output + row.cacheRead + row.cacheWrite;
}

function fileBytes(file: string): number {
	const wal = `${file}-wal`;
	return statSync(file).size + (existsSync(wal) ? statSync(wal).size : 0);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The report as text for the terminal. */
export function formatReport(report: SessionReport, tildify: (path: string) => string): string {
	const { session, turns, cells, guards, jobs } = report;
	const wall =
		turns.wallMs === null ? "wall time not recorded" : `${formatDuration(turns.wallMs)} first to last entry`;
	return [
		labeled("Session", `${session.id}  ${session.title ?? "(untitled)"}`),
		labeled("  cwd", tildify(session.cwd)),
		labeled("  created", `${localTime(session.createdAt)}, updated ${localTime(session.updatedAt)}`),
		labeled("  file", session.fileBytes === null ? "not recorded" : formatBytes(session.fileBytes)),
		labeled("Turns", `${plural(turns.userInputs, "user input")}, ${wall}`),
		labeled("Cells", `${cells.count}: ${cells.failed} failed, ${cells.interrupted} interrupted`),
		labeled("  calls", formatCalls(cells)),
		labeled("Subagents", formatSubagents(report.subagents)),
		...formatUsage(report.usage),
		labeled(
			"Guards",
			guards === null
				? "not recorded"
				: `${guards.secretsMasked} secrets masked, ${guards.lokiRefused} Loki refusals, ${guards.lokiNotes} Loki notes (${plural(guards.cells, "cell")})`,
		),
		labeled("Jobs", jobs === null ? "not recorded" : `${jobs.ids.length} started (${plural(jobs.cells, "cell")})`),
	].join("\n");
}

const LABEL_WIDTH = 11;

function labeled(label: string, text: string): string {
	return `${label.padEnd(LABEL_WIDTH)}${text}`;
}

/** One line of `makora usage --last`: when, how much, what it cost, and the title. */
export function formatReportLine(report: SessionReport, tildify: (path: string) => string): string {
	const { session, turns, cells, usage } = report;
	const total = usage.total;
	return [
		session.id,
		localTime(session.updatedAt),
		plural(turns.userInputs, "input"),
		plural(cells.count, "cell"),
		total === null ? "tokens not recorded" : `${formatCount(tokens(total))} tokens`,
		total === null ? "cost not recorded" : formatCost(total.costUsd, total.costComplete),
		tildify(session.cwd),
		session.title ?? "(untitled)",
	].join("  ");
}

function formatCalls(cells: SessionReport["cells"]): string {
	const named = Object.entries(cells.calls)
		.sort(([left, a], [right, b]) => b - a || left.localeCompare(right))
		.map(([name, calls]) => `${name} ${calls}`);
	if (cells.unlistedCalls > 0) named.push(`${cells.unlistedCalls} more not listed by name`);
	return named.length === 0 ? "none" : named.join(", ");
}

function formatSubagents(subagents: SessionReport["subagents"]): string {
	if (subagents.count === 0) return "none";
	const stopped = Object.entries(subagents.stopped).map(([reason, number]) => `${reason} ${number}`);
	const states = [
		...(subagents.queued > 0 ? [`${subagents.queued} queued`] : []),
		...(subagents.running > 0 ? [`${subagents.running} running`] : []),
		`${subagents.done} done`,
		`${Object.values(subagents.stopped).reduce((total, number) => total + number, 0)} stopped${stopped.length === 0 ? "" : ` (${stopped.join(", ")})`}`,
		`${subagents.merged} merged`,
		`${subagents.removed} removed`,
	];
	return `${subagents.count}: ${states.join(", ")}; max depth ${subagents.maxDepth ?? "not recorded"}`;
}

function formatUsage(usage: SessionReport["usage"]): string[] {
	if (usage.total === null) return [labeled("Tokens", "not recorded")];
	const rows = [
		...usage.models.map((row) => ({ ...row, label: row.name, complete: true })),
		...usage.tools.map((row) => ({ ...row, label: `tool ${row.name}`, complete: true })),
		{ ...usage.total, label: "total", complete: usage.total.costComplete },
	];
	const cells = rows.map((row) => [
		row.label,
		formatCount(row.input),
		formatCount(row.output),
		formatCount(row.cacheRead),
		formatCount(row.cacheWrite),
		formatCost(row.costUsd, row.complete),
	]);
	const table = [["", "input", "output", "cache read", "cache write", "cost"], ...cells];
	const widths = table[0]!.map((_, column) => Math.max(...table.map((line) => line[column]!.length)));
	return table.map((line, index) =>
		labeled(
			index === 0 ? "Tokens" : "",
			line
				.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)))
				.join("  "),
		),
	);
}

function formatCost(costUsd: number | null, complete: boolean): string {
	if (costUsd === null) return "unknown";
	return complete ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(4)} + unknown`;
}

function formatCount(value: number): string {
	return value.toLocaleString("en-US");
}

function plural(value: number, noun: string): string {
	return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function localTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}
