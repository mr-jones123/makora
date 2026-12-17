// User settings in `<home>/settings.json`: the default model, thinking level, REPL snapshots, subagent worktrees and
// limits, the worktree setup commands the user approved, the pstack model roles, and memory's vault, embeddings, dream
// budget, dreamer and automatic dreams, and whether Loki checks writes. Read through getters at each use, so an edit by `/model`, `/thinking`, `/pstack`, `/wiki-setup`, or another
// process applies without a restart.
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { HarnessSettings, ModelRef } from "@earendil-works/pi-durable";
import { DEFAULT_DREAM_MODEL, type DreamerModel, parseDreamModel } from "./memory/dreamer.ts";
import { DEFAULT_EMBED, type EmbedConfig } from "./memory/embed.ts";
import { DEFAULT_WIKI_FOLDER, folderProblem } from "./memory/wiki-setup.ts";
import { type NotesConfig, type NotesSettings, notesConfig, parseNotes } from "./notes.ts";
import { type PstackConfig, type PstackSettings, parsePstack, pstackConfig, pstackSettings } from "./pstack.ts";

/** The contents of `settings.json`. */
export interface MakoraSettings {
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
	/** The model that names sessions; default the one the conversation runs on. */
	readonly titleModel?: ModelRef;
	/** Whether persistent sessions snapshot REPL variables after each cell; default true. */
	readonly snapshots?: boolean;
	/** Seconds a python cell holds its turn before it goes on in the background (detaches); default 10. */
	readonly detachAfterSeconds?: number;
	/** Where subagent worktrees go; defaults are the temp folder (review) and `<home>/worktrees` (write). */
	readonly worktrees?: { readonly review?: string; readonly write?: string };
	readonly agents?: {
		/** Children running at once per session; further ones queue. Default 4. */
		readonly maxRunning?: number;
		/** How long a repository's worktree setup command may run before it is killed. Default 10. */
		readonly setupTimeoutMinutes?: number;
		/** The worktree setup commands the user let run, each for one repository. */
		readonly approvedSetups?: readonly SetupApproval[];
	};
	/** The pstack tiers, budget and roles that differ from the defaults. */
	readonly pstack?: PstackSettings;
	/** Memory: the wiki's vault and folder, embeddings, and the dream budget. */
	readonly memory?: MemorySettings;
	/** Project notes: the vault folder they go into, and whether finished work is written up unasked. */
	readonly notes?: NotesSettings;
	readonly skills?: {
		/** List makora's own user-invoked skills in the prompt for the model to use on its own; default true. */
		readonly proactive?: boolean;
		/** Open a message that asks for engineering work with the poteto-mode playbook that fits it; default true. */
		readonly playbooks?: boolean;
	};
	readonly loki?: {
		/** Run Loki on the model's writes in every git repository, with a policy's rules or Loki's built-in ones; default true. */
		readonly enabled?: boolean;
	};
}

/** The `memory` block of `settings.json`. */
export interface MemorySettings {
	/** The Obsidian vault `/wiki` renders into, set by `/wiki-setup`. */
	readonly vault?: string;
	/** The folder of the vault makora owns; default `makora`. */
	readonly folder?: string;
	/** Ollama's base URL; default `http://127.0.0.1:11434`. */
	readonly ollamaUrl?: string;
	/** The Ollama embedding model; default `embeddinggemma-2`. */
	readonly embedModel?: string;
	/** What one dream may spend, in US dollars; default 2. */
	readonly dreamBudgetUsd?: number;
	/** The consolidation dream's labeler: `ollama/<name>` or `<provider>/<modelId>`; default makora's local dreamer. */
	readonly dreamModel?: string;
	/** Start a consolidation dream in the background when a session closes with unconsolidated claims; default false. */
	readonly autoDream?: boolean;
	/** Sweep the project's changed sessions when a session closes, at most once a day per project; default false. */
	readonly autoSweep?: boolean;
	/** Send a pair the dreamer may have got wrong to the pstack judge tier, within the dream's budget; default true. */
	readonly escalate?: boolean;
	/** Before each message the user sends, add the claims of earlier sessions that bear on it; default true. */
	readonly recall?: boolean;
}

/** The memory choices in effect, defaults filled in. */
export interface MemoryConfig {
	readonly vault: string | undefined;
	readonly folder: string;
	readonly embed: EmbedConfig;
	readonly dreamBudgetUsd: number;
	readonly dreamer: DreamerModel;
	readonly autoDream: boolean;
	readonly autoSweep: boolean;
	readonly escalate: boolean;
	readonly recall: boolean;
}

/** A repository's worktree setup command the user approved: the repository's top level and the command's SHA-256. */
export type SetupApproval = { readonly repository: string; readonly sha256: string };

/** Live view of `settings.json`. */
export interface SettingsFile {
	readonly model: ModelRef | undefined;
	readonly thinkingLevel: ModelThinkingLevel | undefined;
	readonly titleModel: ModelRef | undefined;
	readonly snapshots: boolean;
	readonly detachAfterSeconds: number;
	readonly worktrees: { readonly review?: string; readonly write?: string };
	readonly maxRunningAgents: number;
	/** The skill choices in effect, defaults filled in. */
	readonly skills: { readonly proactive: boolean; readonly playbooks: boolean };
	/** The Loki choices in effect, defaults filled in. */
	readonly loki: { readonly enabled: boolean };
	readonly setupTimeoutMinutes: number;
	/** The pstack choices in effect, defaults filled in. */
	readonly pstack: PstackConfig;
	/** The memory choices in effect, defaults filled in. */
	readonly memory: MemoryConfig;
	/** The notes choices in effect: the vault defaults to memory's, and the folder is never the one `/wiki` owns. */
	readonly notes: NotesConfig;
	/** What parsing the file dropped, one message each; empty when nothing was. */
	readonly warnings: readonly string[];
	/** Whether the user approved `approval`'s command for its repository. */
	setupApproved(approval: SetupApproval): boolean;
	/** Write `change` over the current file; `undefined` fields stay as they are. */
	update(change: MakoraSettings): void;
	/** Add `approval` to the approved setup commands, unless it is there. */
	approveSetup(approval: SetupApproval): void;
	/** Store `config` as the pstack choices: what differs from the defaults, or no `pstack` field when nothing does. */
	setPstack(config: PstackConfig): void;
	/** Write `change` over the memory block; `undefined` fields stay as they are. */
	setMemory(change: MemorySettings): void;
	/** Harness run policy, read live from this file. */
	readonly harness: HarnessSettings;
}

const DEFAULT_MAX_RUNNING = 4;

const DEFAULT_DETACH_AFTER_S = 10;
const DEFAULT_DREAM_BUDGET_USD = 2;
const DEFAULT_SETUP_TIMEOUT_MINUTES = 10;

/** A live view of the settings file at `file`; a missing or unreadable file reads as empty settings. */
export function openSettings(file: string): SettingsFile {
	let cached: ({ mtimeMs: number } & ParsedSettings) | undefined;
	const parsed = (): ParsedSettings => {
		let mtimeMs: number;
		try {
			mtimeMs = statSync(file).mtimeMs;
		} catch {
			return { value: {}, warnings: [] };
		}
		if (cached?.mtimeMs !== mtimeMs) cached = { mtimeMs, ...parseSettings(readJson(file)) };
		return cached;
	};
	const current = (): MakoraSettings => parsed().value;
	const harness: HarnessSettings = {
		retry: { maxRetries: 3 },
		compaction: { enabled: true },
		toolExecution: "parallel",
		// A job's or cell's end is a steer too: one per boundary would make the user's message wait behind them.
		steeringMode: "all",
	};
	const write = (next: MakoraSettings): void => {
		const temporary = `${file}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(next, null, "\t")}\n`);
		renameSync(temporary, file);
		cached = undefined;
	};
	const update = (change: MakoraSettings): void => {
		const defined = Object.entries(change).filter(([, value]) => value !== undefined);
		write({ ...current(), ...Object.fromEntries(defined) });
	};
	const setupApproved = ({ repository, sha256 }: SetupApproval): boolean =>
		(current().agents?.approvedSetups ?? []).some((each) => each.repository === repository && each.sha256 === sha256);
	return {
		get model() {
			return current().model;
		},
		get thinkingLevel() {
			return current().thinkingLevel;
		},
		get titleModel() {
			return current().titleModel;
		},
		get snapshots() {
			return current().snapshots ?? true;
		},
		get detachAfterSeconds() {
			return current().detachAfterSeconds ?? DEFAULT_DETACH_AFTER_S;
		},
		get worktrees() {
			return current().worktrees ?? {};
		},
		get skills() {
			const skills = current().skills ?? {};
			return { proactive: skills.proactive ?? true, playbooks: skills.playbooks ?? true };
		},
		get loki() {
			return { enabled: current().loki?.enabled ?? true };
		},
		get maxRunningAgents() {
			return current().agents?.maxRunning ?? DEFAULT_MAX_RUNNING;
		},
		get setupTimeoutMinutes() {
			return current().agents?.setupTimeoutMinutes ?? DEFAULT_SETUP_TIMEOUT_MINUTES;
		},
		get pstack() {
			return pstackConfig(current().pstack);
		},
		get memory() {
			const memory = current().memory ?? {};
			const url = memory.ollamaUrl ?? DEFAULT_EMBED.url;
			return {
				vault: memory.vault,
				folder: memory.folder ?? DEFAULT_WIKI_FOLDER,
				embed: { url, model: memory.embedModel ?? DEFAULT_EMBED.model },
				dreamBudgetUsd: memory.dreamBudgetUsd ?? DEFAULT_DREAM_BUDGET_USD,
				// parseMemory keeps only a dreamModel that parses.
				dreamer: parseDreamModel(memory.dreamModel ?? DEFAULT_DREAM_MODEL, url)!,
				autoDream: memory.autoDream ?? false,
				autoSweep: memory.autoSweep ?? false,
				escalate: memory.escalate ?? true,
				recall: memory.recall ?? true,
			};
		},
		get notes() {
			const { notes, memory } = current();
			return notesConfig(notes, memory?.vault, memory?.folder ?? DEFAULT_WIKI_FOLDER);
		},
		get warnings() {
			return parsed().warnings;
		},
		setupApproved,
		update,
		approveSetup(approval) {
			if (setupApproved(approval)) return;
			const agents = current().agents;
			update({ agents: { ...agents, approvedSetups: [...(agents?.approvedSetups ?? []), approval] } });
		},
		setPstack(config) {
			const { pstack: _, ...rest } = current();
			const pstack = pstackSettings(config);
			write(pstack === undefined ? rest : { ...rest, pstack });
		},
		setMemory(change) {
			const defined = Object.entries(change).filter(([, value]) => value !== undefined);
			update({ memory: { ...current().memory, ...Object.fromEntries(defined) } });
		},
		harness,
	};
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** The settings read from the file, and what parsing dropped. */
type ParsedSettings = { readonly value: MakoraSettings; readonly warnings: readonly string[] };

// `settings.json` is user-edited: the trust boundary of settings.
function parseSettings(raw: unknown): ParsedSettings {
	if (typeof raw !== "object" || raw === null) return { value: {}, warnings: [] };
	const {
		model,
		thinkingLevel,
		titleModel,
		snapshots,
		detachAfterSeconds,
		worktrees,
		agents,
		pstack,
		memory,
		notes,
		skills,
		loki,
	} = raw as Record<string, unknown>;
	const settings: {
		-readonly [Key in keyof MakoraSettings]: MakoraSettings[Key];
	} = { ...parseNotes(notes) };
	for (const key of ["model", "titleModel"] as const) {
		const ref = key === "model" ? model : titleModel;
		if (typeof ref !== "object" || ref === null) continue;
		const { provider, modelId } = ref as Record<string, unknown>;
		if (typeof provider === "string" && typeof modelId === "string") settings[key] = { provider, modelId };
	}
	const level = MODEL_THINKING_LEVELS.find((candidate) => candidate === thinkingLevel);
	if (level !== undefined) settings.thinkingLevel = level;
	if (typeof snapshots === "boolean") settings.snapshots = snapshots;
	if (typeof detachAfterSeconds === "number" && Number.isFinite(detachAfterSeconds) && detachAfterSeconds > 0)
		settings.detachAfterSeconds = detachAfterSeconds;
	if (typeof worktrees === "object" && worktrees !== null) {
		const { review, write } = worktrees as Record<string, unknown>;
		settings.worktrees = {
			...(typeof review === "string" ? { review } : {}),
			...(typeof write === "string" ? { write } : {}),
		};
	}
	if (typeof agents === "object" && agents !== null) settings.agents = parseAgents(agents as Record<string, unknown>);
	if (typeof memory === "object" && memory !== null) settings.memory = parseMemory(memory as Record<string, unknown>);
	if (typeof skills === "object" && skills !== null) {
		const { proactive, playbooks } = skills as Record<string, unknown>;
		settings.skills = {
			...(typeof proactive === "boolean" ? { proactive } : {}),
			...(typeof playbooks === "boolean" ? { playbooks } : {}),
		};
	}
	if (typeof loki === "object" && loki !== null) {
		const { enabled } = loki as Record<string, unknown>;
		settings.loki = typeof enabled === "boolean" ? { enabled } : {};
	}
	if (pstack === undefined) return { value: settings, warnings: [] };
	const parsedPstack = parsePstack(pstack);
	settings.pstack = parsedPstack.settings;
	return { value: settings, warnings: parsedPstack.warnings };
}

function parseMemory(raw: Record<string, unknown>): MemorySettings {
	const { vault, folder, ollamaUrl, embedModel, dreamBudgetUsd, dreamModel, autoDream, autoSweep, escalate, recall } =
		raw;
	const text = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value : undefined);
	return {
		...(text(vault) === undefined ? {} : { vault: text(vault) }),
		...(text(folder) === undefined || folderProblem(folder as string) !== undefined
			? {}
			: { folder: folder as string }),
		...(text(ollamaUrl) === undefined ? {} : { ollamaUrl: text(ollamaUrl) }),
		...(text(embedModel) === undefined ? {} : { embedModel: text(embedModel) }),
		...(typeof dreamBudgetUsd === "number" && dreamBudgetUsd > 0 ? { dreamBudgetUsd } : {}),
		...(text(dreamModel) === undefined || parseDreamModel(dreamModel as string, "") === undefined
			? {}
			: { dreamModel: dreamModel as string }),
		...(typeof autoDream === "boolean" ? { autoDream } : {}),
		...(typeof autoSweep === "boolean" ? { autoSweep } : {}),
		...(typeof escalate === "boolean" ? { escalate } : {}),
		...(typeof recall === "boolean" ? { recall } : {}),
	};
}

function parseAgents(raw: Record<string, unknown>): NonNullable<MakoraSettings["agents"]> {
	const { maxRunning, setupTimeoutMinutes, approvedSetups } = raw;
	const approved = Array.isArray(approvedSetups)
		? approvedSetups.flatMap((each: unknown) => {
				if (typeof each !== "object" || each === null) return [];
				const { repository, sha256 } = each as Record<string, unknown>;
				return typeof repository === "string" && typeof sha256 === "string" ? [{ repository, sha256 }] : [];
			})
		: [];
	return {
		...(typeof maxRunning === "number" && Number.isInteger(maxRunning) && maxRunning >= 1 ? { maxRunning } : {}),
		...(typeof setupTimeoutMinutes === "number" && setupTimeoutMinutes > 0 ? { setupTimeoutMinutes } : {}),
		...(approved.length === 0 ? {} : { approvedSetups: approved }),
	};
}
