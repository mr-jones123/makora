// The one-row bars around the transcript: top bar, activity dock, status row, hint rows, and rules.
import { basename } from "node:path";
import { type Component, getKeybindings, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentRecord } from "../agents/types.ts";
import type { ForkRecord } from "../fork.ts";
import { describeExit } from "../kernel/kernel.ts";
import type { KernelStatus } from "../kernel/manager.ts";
import { type Todo, todoCounts } from "../todos.ts";
import type { AccountLabel } from "./account-label.ts";
import { type AgentKind, whereOf } from "./dashboard.ts";
import { keyName } from "./keybindings.ts";
import type { FeedState } from "./session-feed.ts";
import { theme } from "./theme.ts";

/** A component of one row computed at each render from `line(width)`. */
export class Line implements Component {
	readonly #line: (width: number) => string;

	constructor(line: (width: number) => string) {
		this.#line = line;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return [truncateToWidth(this.#line(width), width, "…")];
	}
}

/** A horizontal rule in the border color. */
export function rule(): Line {
	return new Line((width) => theme.border("─".repeat(width)));
}

/** `left` and `right` on one row, `left` truncated so `right` always fits. */
export function spread(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	const room = width - rightWidth - 1;
	if (room < 8) return truncateToWidth(left, width, "…");
	const shown = truncateToWidth(left, room, "…");
	return `${shown}${" ".repeat(Math.max(1, width - visibleWidth(shown) - rightWidth))}${right}`;
}

/** The top bar's data. */
export interface TopBar {
	/** On a conversation other than the main one: `viewing <name> · <mode> · <branch> · esc back to main`. */
	readonly viewing: string | undefined;
	readonly title: string | undefined;
	readonly cwd: string;
	readonly costUsd: number;
	/** The shown conversation's plan mode is on. */
	readonly planMode: boolean;
	/** The model handed over a plan that waits for the user's answer; `/plan review` opens it. */
	readonly planReady: boolean;
	/** The running makora's version, such as `0.8.0` or `0.8.0+dev`. */
	readonly version: string;
}

/** The window title: `makora - <title> - <folder>`, or `makora - <folder>` before the first input names the session. */
export function terminalTitle(title: string | undefined, cwd: string): string {
	const folder = basename(cwd);
	return title === undefined ? `makora - ${folder}` : `makora - ${title} - ${folder}`;
}

/**
 * `makora <version> · [plan mode · ][plan ready /plan review · ][viewing … · ]<title> · <cwd>` with `$<cost>` on the
 * right.
 */
export function topBar(bar: TopBar, width: number): string {
	const mode = bar.planMode ? theme.dim(" · ") + theme.bold(theme.warning("plan mode")) : "";
	const ready = bar.planReady
		? theme.dim(" · ") + theme.bold(theme.accent("plan ready")) + theme.muted(" /plan review")
		: "";
	const plan = `${mode}${ready}`;
	const viewing = bar.viewing === undefined ? "" : theme.dim(" · ") + theme.bold(theme.warning(bar.viewing));
	const title = bar.title ? ` · ${bar.title}` : "";
	const name = `${theme.bold(theme.accent("makora"))} ${theme.muted(bar.version)}`;
	const left = `${name}${plan}${viewing}${theme.muted(`${title} · ${bar.cwd}`)}`;
	return spread(left, theme.muted(formatCost(bar.costUsd)), width);
}

/** The activity dock's data. */
export interface Dock {
	readonly running: number;
	readonly waiting: number;
	readonly worktrees: number;
	/** Background jobs and detached cells of the shown conversation still running. */
	readonly jobs: number;
	/** Context and compaction state, such as `auto-compact on` or `compacting`. */
	readonly context: string;
	/** The active conversation's Python kernel; shown once one started. */
	readonly kernel?: KernelStatus;
	/** The shown conversation's todo list; the dock item is left out while it is empty. */
	readonly todos?: readonly Todo[];
}

/** The dock's data from the shown conversation's state (none before a session is open) and the session's worktrees. */
export function dockOf(state: FeedState | undefined, worktrees: number): Dock {
	if (state === undefined) return { running: 0, waiting: 0, worktrees, jobs: 0, context: contextOf(undefined) };
	const { running, waiting, jobs, cells, kernel, live, todos } = state;
	return { running, waiting, worktrees, jobs: jobs.length + cells.length, context: contextOf(live), kernel, todos };
}

function contextOf(live: FeedState["live"]): string {
	if (live?.compactions?.length) return "compacting";
	return live?.compactionFailure ? "compaction failed" : "auto-compact on";
}

/**
 * `◆ N running · ◌ N waiting · N worktrees · [N jobs · ]<kernel> · <context>[ · todos D/T · <id> <text>]`; the item worked
 * on comes last, so a narrow row cuts its text first.
 */
export function dockLine(dock: Dock): string {
	const running = `◆ ${dock.running} running`;
	const kernel = dock.kernel === undefined ? undefined : kernelLabel(dock.kernel);
	return [
		dock.running > 0 ? theme.success(running) : theme.muted(running),
		theme.muted(`◌ ${dock.waiting} waiting`),
		theme.muted(`${dock.worktrees} worktrees`),
		...(dock.jobs > 0 ? [theme.shell(`${dock.jobs} ${dock.jobs === 1 ? "job" : "jobs"}`)] : []),
		...(kernel === undefined ? [] : [dock.kernel?.state === "dead" ? theme.warning(kernel) : theme.muted(kernel)]),
		theme.muted(dock.context),
		...todosItem(dock.todos ?? []),
	].join(theme.dim(" · "));
}

/** `todos 2/5`, then `t3 <text>` for the item being worked on; nothing for an empty list. */
function todosItem(todos: readonly Todo[]): string[] {
	if (todos.length === 0) return [];
	const { done, total } = todoCounts(todos);
	const doing = todos.find((item) => item.status.kind === "doing");
	const count = `todos ${done}/${total}`;
	return [
		done === total ? theme.success(count) : theme.accent(count),
		...(doing === undefined ? [] : [theme.text(`${doing.id} ${doing.text}`)]),
	];
}

/** `py running 3 vars @ cell 7 45 MB`, `py dead (exit 137)`, or undefined before a kernel started. */
export function kernelLabel(status: KernelStatus): string | undefined {
	switch (status.state) {
		case "none":
			return undefined;
		case "starting":
			return "py starting";
		case "dead":
			return `py dead${status.exit === undefined ? "" : ` (${describeExit(status.exit)})`}`;
		case "running":
		case "restored": {
			const saved = status.snapshotCell === undefined ? "" : ` @ cell ${status.snapshotCell}`;
			const memory = status.peakRssBytes === undefined ? "" : ` ${Math.round(status.peakRssBytes / 1e6)} MB`;
			return `py ${status.state} ${status.variables} vars${saved}${memory}`;
		}
	}
}

/** The status row's data. */
export interface StatusRow {
	readonly model: string;
	readonly thinking: string;
	readonly cwd: string;
	readonly branch: string | undefined;
	readonly contextTokens: number | undefined;
	readonly contextWindow: number | undefined;
	readonly account: AccountLabel | undefined;
}

const GAUGE_CELLS = 20;

// A folder shorter than this says nothing; the status row drops it instead.
const MIN_FOLDER = 8;

/**
 * `<model> · <thinking> · <cwd> (<branch>) · ctx <gauge> NN% of <window>` with the account label on the right. A narrow
 * row shortens the folder from its start, then drops it, before the context gauge loses a cell.
 */
export function statusLine(row: StatusRow, width: number): string {
	const ratio =
		row.contextTokens !== undefined && row.contextWindow ? Math.min(1, row.contextTokens / row.contextWindow) : 0;
	const filled = Math.round(ratio * GAUGE_CELLS);
	const gauge = `${theme.accent("━".repeat(filled))}${theme.border("━".repeat(GAUGE_CELLS - filled))}`;
	const window = row.contextWindow === undefined ? "?" : formatTokens(row.contextWindow);
	const context = `${theme.muted(" · ctx ")}${gauge}${theme.muted(` ${Math.round(ratio * 100)}% of ${window}`)}`;
	const model = theme.accent(`${row.model} · ${row.thinking}`);
	const label = row.account?.text ?? "";
	const right = label === "" ? "" : row.account?.warn ? theme.warning(label) : theme.muted(label);
	const where = row.branch === undefined ? row.cwd : `${row.cwd} (${row.branch})`;
	const separator = " · ";
	const room =
		width -
		visibleWidth(model) -
		visibleWidth(context) -
		(right === "" ? 0 : visibleWidth(right) + 1) -
		separator.length;
	const folder = room >= MIN_FOLDER ? theme.muted(`${separator}${fitStart(where, room)}`) : "";
	return spread(`${model}${folder}${context}`, right, width);
}

/** A hint row: `<key> <label>` pairs joined by ` · `. */
export function hintLine(hints: readonly (readonly [keys: readonly string[], label: string])[]): string {
	return theme.muted(
		hints
			.filter(([keys]) => keys.length > 0)
			.map(([keys, label]) => `${keys.map(keyName).join("")} ${label}`)
			.join(" · "),
	);
}

/** A cost as `$0.00`, with more digits below a cent. */
export function formatCost(usd: number): string {
	return usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** A token count as `950`, `12k`, `1.2M`. */
export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
	if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
	return String(tokens);
}

/** Elapsed time as `12s`, `3m05s`, `2h04m`. */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

/** `text` cut from the start to `width` columns, so a path keeps its file name. */
export function fitStart(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	const chars = [...text];
	while (chars.length > 0 && visibleWidth(chars.join("")) > width - 1) chars.shift();
	return `…${chars.join("")}`;
}

/** The bar's "viewing" part: an aside, a fork's or a subagent's name and place, and the keys that leave it. */
export function viewingLabel(
	aside: boolean,
	agent: AgentRecord | undefined,
	fork: ForkRecord | undefined,
): string | undefined {
	const back = getKeybindings().getKeys("app.back")[0];
	if (aside) {
		const send = getKeybindings().getKeys("app.aside.send")[0];
		return [
			"aside",
			"read only",
			...(send === undefined ? [] : [`${keyName(send)} send to main`]),
			...(back === undefined ? [] : [`${keyName(back)} discard`]),
		].join(" · ");
	}
	const who: AgentKind | undefined =
		agent !== undefined ? { kind: "agent", record: agent } : fork !== undefined ? { kind: "fork", fork } : undefined;
	if (who === undefined) return undefined;
	const [name, mode] = who.kind === "agent" ? [who.record.name, who.record.mode] : [who.fork.label, "fork"];
	const parts = [`viewing ${name}`, mode, whereOf(who, undefined)];
	return [...parts, ...(back === undefined ? [] : [`${keyName(back)} back to main`])].join(" · ");
}

/** The status row's warning after a first Ctrl+C on an idle, empty editor: the second one exits. */
export function exitHint(): string {
	const cancel = getKeybindings().getKeys("app.cancel")[0];
	return theme.warning(`press ${cancel === undefined ? "it" : keyName(cancel)} again to exit`);
}
