// Memory's commands, shared by the command line and the TUI: starting, watching and canceling a dream, running one as
// the worker process, setting up the wiki and rendering it. Each returns the text to show.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRef } from "@earendil-works/pi-durable";
import { defaultModel, type MakoraApp } from "../app.ts";
import { FAKE_MODEL } from "../models.ts";
import { tildify } from "../paths.ts";
import { clampThinking, type Tier } from "../pstack.ts";
import { benchReport, readBenchPairs, runBench } from "./bench.ts";
import {
	cancelDream,
	type DreamKind,
	type DreamRow,
	type DreamWork,
	dreamRow,
	runDream,
	spawnDreamWorker,
	startDream,
} from "./dream.ts";
import { dreamWaiting } from "./dream-consolidate.ts";
import { setupDreamer } from "./dream-setup.ts";
import { type DreamModel, sweepWaiting } from "./dream-sweep.ts";
import {
	type DreamerModel,
	dreamModelName,
	type Labeler,
	ollamaLabeler,
	parseDreamModel,
	registryLabeler,
} from "./dreamer.ts";
import { type Project, projectOf } from "./project.ts";
import { type MemoryStore, memoryPath, openMemory } from "./store.ts";
import { renderWiki, wikiData, writeWiki } from "./wiki.ts";
import { setupWiki } from "./wiki-setup.ts";

/**
 * `/dream` (a consolidation) or `/dream sweep`: start a dream of `kind` for the project of `cwd` and its detached
 * worker.
 */
export async function dreamCommand(app: MakoraApp, cwd: string, kind: DreamKind): Promise<string> {
	const project = await projectOf(cwd);
	const { dreamBudgetUsd } = app.settings.memory;
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const model = kind === "consolidate" ? dreamModelName(dreamerOf(app)) : undefined;
		const start = startDream(store, app.paths.home, {
			project,
			cwd,
			budgetUsd: dreamBudgetUsd,
			kind,
			...(model === undefined ? {} : { model }),
		});
		if (start.kind === "busy")
			return `Dream ${start.id ?? "?"} is still running; /dream status shows it, /dream cancel stops it.`;
		const log = spawnDreamWorker(app.paths.home, start.id, app.fake);
		const what = kind === "consolidate" ? `consolidating saved claims with ${model}` : "reading recent sessions";
		return `Dream ${start.id} started for ${project.name}, ${what}, budget $${dreamBudgetUsd.toFixed(2)}. /dream status shows how it goes; its log is ${tildify(log)}.`;
	} finally {
		store.close();
	}
}

/** The dreamer in effect: the settings' choice, or the fake model in fake mode, which runs no Ollama. */
function dreamerOf(app: MakoraApp): DreamerModel {
	return app.fake
		? { kind: "registry", provider: FAKE_MODEL.provider, modelId: FAKE_MODEL.modelId }
		: app.settings.memory.dreamer;
}

/** A labeler for `dreamer`, or why there is none: a registry model makora does not know. */
function labelerOf(app: MakoraApp, dreamer: DreamerModel): Labeler | string {
	if (dreamer.kind === "ollama") return ollamaLabeler(dreamer);
	const model = app.models.getModel(dreamer.provider, dreamer.modelId);
	return model === undefined
		? `makora knows no model ${dreamModelName(dreamer)}; set memory.dreamModel to one /model lists`
		: registryLabeler(app.models, model);
}

/** `/dream setup`: get Ollama, the dreamer and the embedding model ready, and check the dreamer answers. */
export async function dreamSetupCommand(app: MakoraApp): Promise<string> {
	const dreamer = dreamerOf(app);
	const labeler = labelerOf(app, dreamer);
	if (typeof labeler === "string") return `The dreamer is not ready: ${labeler}.`;
	const setup = await setupDreamer(dreamer, app.settings.memory.embed, labeler);
	return setup.lines.join("\n");
}

/**
 * When a session of `cwd`'s project closes, start in the background the dream `closingDream` picks, if any and no dream
 * is running. Returns what it did, or undefined when it did nothing.
 */
export async function autoDreamCommand(app: MakoraApp, cwd: string): Promise<string | undefined> {
	const { autoSweep, autoDream, dreamBudgetUsd } = app.settings.memory;
	if (!autoSweep && !autoDream) return undefined;
	const project = await projectOf(cwd);
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const kind = await closingDream(store, app.paths.sessions, project, { autoSweep, autoDream }, Date.now());
		if (kind === undefined) return undefined;
		const model = kind === "consolidate" ? dreamModelName(dreamerOf(app)) : undefined;
		const start = startDream(store, app.paths.home, {
			project,
			cwd,
			budgetUsd: dreamBudgetUsd,
			kind,
			...(model === undefined ? {} : { model }),
		});
		if (start.kind === "busy") return undefined;
		spawnDreamWorker(app.paths.home, start.id, app.fake);
		return kind === "sweep"
			? `Dream ${start.id} started to sweep ${project.name}'s recent sessions (at most once a day).`
			: `Dream ${start.id} started to consolidate ${project.name}'s saved claims.`;
	} finally {
		store.close();
	}
}

// A sweep spends on the pstack tiers without the user asking: once a day per project bounds it to one budget a day.
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The dream a closing session starts: with `autoSweep`, a sweep when a session of the project changed since the last
 * dream read it and no sweep of the project started in the last 24 hours; else with `autoDream`, a consolidation when
 * claims wait for one; else none.
 */
export async function closingDream(
	store: MemoryStore,
	sessionsDir: string,
	project: Project,
	memory: { readonly autoSweep: boolean; readonly autoDream: boolean },
	now: number,
): Promise<DreamKind | undefined> {
	if (memory.autoSweep) {
		const last = store.db
			.prepare("SELECT max(created_at) AS at FROM dreams WHERE kind = 'sweep' AND project = ?")
			.get(project.id) as { at: number | null };
		const rested = last.at === null || now - last.at >= SWEEP_INTERVAL_MS;
		if (rested && (await sweepWaiting(store, sessionsDir, project.id))) return "sweep";
	}
	if (memory.autoDream && dreamWaiting(store, project.id)) return "consolidate";
	return undefined;
}

/**
 * `makora dream bench <file>`: run the labelled pairs in `file` through the dreamer, and with `escalate` the pairs its
 * odds send on through the pstack judge tier, and report how each did.
 */
export async function dreamBenchCommand(
	app: MakoraApp,
	file: string,
	options: { readonly limit: number | undefined; readonly escalate: boolean },
): Promise<string> {
	const { pairs, skipped } = readBenchPairs(readFileSync(file, "utf8"));
	const chosen = options.limit === undefined ? pairs : pairs.slice(0, options.limit);
	if (chosen.length === 0) return `No labelled pair in ${file}.`;
	const dreamer = dreamerOf(app);
	const labeler = labelerOf(app, dreamer);
	if (typeof labeler === "string") return `The dreamer is not ready: ${labeler}.`;
	const judge = options.escalate ? await tierModel(app, "judge") : undefined;
	if (options.escalate && judge === undefined) return "No judge model: log in to a provider or set one with /pstack.";
	const escalate = judge === undefined ? undefined : registryLabeler(app.models, judge.model);
	const { rows, cost } = await runBench(chosen, labeler, escalate, (done) => {
		if (done % 25 === 0 || done === chosen.length) process.stderr.write(`${done} of ${chosen.length} pairs\n`);
	});
	const report = benchReport(rows, { dreamer: dreamModelName(dreamer), judge: judge?.model.id }, cost);
	return skipped.length === 0 ? report : `${report}\nSkipped lines that are not labelled pairs: ${skipped.join(", ")}`;
}

/** `/dream status [id]`: dream `id`, or the newest. */
export function dreamStatusCommand(app: MakoraApp, id: number | undefined): string {
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const dream = dreamRow(store, id);
		return dream === undefined
			? id === undefined
				? "No dream yet; /dream starts one."
				: `No dream ${id}.`
			: describeDream(dream);
	} finally {
		store.close();
	}
}

/** `/dream cancel [id]`: stop dream `id`, or the newest. */
export function dreamCancelCommand(app: MakoraApp, id: number | undefined): string {
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const target = id ?? dreamRow(store)?.id;
		if (target === undefined) return "No dream to cancel.";
		const dream = cancelDream(store, target);
		if (dream === undefined) return `No dream ${target}.`;
		return dream.status === "running" ? `Dream ${target} stops at its next step.` : describeDream(dream);
	} finally {
		store.close();
	}
}

/** The worker process: run dream `id` and render the wiki after it, if one is set up. Returns the exit code. */
export async function dreamWorkerCommand(app: MakoraApp, id: number): Promise<number> {
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const dream = dreamRow(store, id);
		const work = dream === undefined ? "no such dream" : await dreamWork(app, dream);
		if (typeof work === "string") {
			store.db
				.prepare("UPDATE dreams SET status = 'failed', error = ?, ended_at = ? WHERE id = ? AND status = 'pending'")
				.run(work, Date.now(), id);
			return 1;
		}
		const status = await runDream(store, id, {
			home: app.paths.home,
			sessionsDir: app.paths.sessions,
			work,
			embed: app.settings.memory.embed,
			log: (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
			afterApply: async () => (app.settings.memory.vault === undefined ? undefined : wikiCommand(app)),
		});
		process.stdout.write(`${new Date().toISOString()} dream ${id}: ${status}\n`);
		return status === "completed" ? 0 : 1;
	} finally {
		store.close();
	}
}

/** `/wiki-setup <vault> [folder]`: make the wiki folder, remember it, and render once. */
export function wikiSetupCommand(app: MakoraApp, vault: string, folder: string | undefined): string {
	const previous = app.settings.memory;
	const chosen = folder ?? previous.folder;
	const setup = setupWiki(vault, chosen);
	if (setup.kind === "refused") return `Wiki not set up: ${setup.reason}.`;
	app.settings.setMemory({ vault: setup.vault, folder: setup.folder });
	const lines = [`Wiki set up at ${tildify(setup.root)}.`, ...setup.notes];
	if (previous.vault !== undefined && join(previous.vault, previous.folder) !== setup.root)
		lines.push(
			`The old wiki folder ${tildify(join(previous.vault, previous.folder))} is left as it was; delete it if you no longer want it.`,
		);
	lines.push(wikiCommand(app));
	return lines.join("\n");
}

/** `/wiki`: render memory into the vault set up by `/wiki-setup`. */
export function wikiCommand(app: MakoraApp): string {
	const { vault, folder } = app.settings.memory;
	if (vault === undefined) return "No wiki yet; /wiki-setup <vault> [folder] sets one up.";
	const setup = setupWiki(vault, folder);
	if (setup.kind === "refused") return `Wiki not rendered: ${setup.reason}.`;
	const store = openMemory(memoryPath(app.paths.home));
	try {
		const result = writeWiki(store, setup.root, renderWiki(wikiData(store), folder));
		return `Wiki rendered at ${tildify(setup.root)}: ${result.written} written, ${result.deleted} deleted, ${result.unchanged} unchanged.`;
	} finally {
		store.close();
	}
}

// A sweep runs on the pstack tiers; a consolidation on the dreamer it was started with, so a settings change while it
// waits does not mix two dreamers in one report.
async function dreamWork(app: MakoraApp, dream: DreamRow): Promise<DreamWork | string> {
	if (dream.kind === "consolidate") {
		const named = dream.model === null ? undefined : parseDreamModel(dream.model, app.settings.memory.embed.url);
		const labeler = labelerOf(app, named ?? dreamerOf(app));
		if (typeof labeler === "string") return labeler;
		const judge = app.settings.memory.escalate ? await tierModel(app, "judge") : undefined;
		return judge === undefined
			? { kind: "consolidate", labeler }
			: {
					kind: "consolidate",
					labeler,
					escalate: { labeler: registryLabeler(app.models, judge.model), name: judge.model.id },
				};
	}
	const analyzer = await tierModel(app, "code");
	const organizer = await tierModel(app, "judge");
	if (analyzer === undefined || organizer === undefined)
		return "no model is available; log in to a provider or set one with /model";
	return { kind: "sweep", models: app.models, analyzer, organizer };
}

/** A dream as `/dream status` shows it. */
export function describeDream(dream: DreamRow): string {
	const sessions = (JSON.parse(dream.sessions) as string[]).length;
	const spent = `$${dream.cost_usd.toFixed(2)} of $${dream.budget_usd.toFixed(2)}`;
	const ended = dream.ended_at === null ? "" : `, ended ${new Date(dream.ended_at).toLocaleString()}`;
	const what =
		dream.kind === "consolidate"
			? `consolidation with ${dream.model ?? "the dreamer"}`
			: `sweep of ${sessions} session(s)`;
	const lines = [`Dream ${dream.id}: ${dream.status}, ${what}, ${spent} spent${ended}.`];
	if (dream.error !== null) lines.push(`Why: ${dream.error}`);
	if (dream.report !== null) lines.push(dream.report);
	return lines.join("\n");
}

// A pstack tier on "session" runs on makora's default model, which is what a new conversation would get.
async function tierModel(app: MakoraApp, tier: Tier): Promise<DreamModel | undefined> {
	const choice = app.settings.pstack.models[tier];
	const ref: ModelRef | undefined = choice === "session" ? await defaultModel(app) : choice.model;
	const model = ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);
	if (model === undefined) return undefined;
	const wanted = choice === "session" ? app.settings.thinkingLevel : choice.thinking;
	const level = wanted === undefined ? "off" : clampThinking(model, wanted);
	return level === "off" ? { model } : { model, reasoning: level };
}
