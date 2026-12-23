// The transcript component: draws the feed's rows, with one fixed summary line per tool call unless cells are expanded.
import { type Component, Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ToolCell, type ToolSummary, type ToolTone, toolSummary } from "../tool-cell.ts";
import type { CellRow, JobRow } from "../transcript-rows.ts";
import { linkifyText } from "./links.ts";
import { mermaidTransform } from "./mermaid.ts";
import type { FeedRow } from "./session-feed.ts";
import { jobColor, markdownTheme, type Paint, theme } from "./theme.ts";

/** What the transcript draws; read at each render. */
export interface TranscriptSource {
	readonly rows: readonly FeedRow[];
	readonly hasEarlier: boolean;
	readonly expanded: boolean;
	/** Animation frame of running markers. */
	readonly frame: number;
}

const OUTPUT_TAIL_LINES = 20;

const TONES: Readonly<Record<ToolTone, Paint>> = {
	success: theme.success,
	error: theme.error,
	running: theme.accent,
	pending: theme.muted,
};

const TOOL_COLORS: Readonly<Record<string, Paint>> = { python: theme.python, bash: theme.shell };

/** A summary's text with the tool's name in its color and the rest in `rest`. */
function summaryText(name: string, summary: ToolSummary, rest: Paint): string {
	const head = TOOL_COLORS[name] ?? rest;
	return `${head(summary.text.slice(0, summary.head))}${rest(summary.text.slice(summary.head))}`;
}

/** Renders the rows of a `TranscriptSource`; Markdown components are kept per row so streaming re-renders little. */
export class TranscriptView implements Component {
	readonly #source: () => TranscriptSource;
	#markdown = new Map<string, Markdown>();
	/** Collapsed thinking rows by row key: a re-render at the same width and text reuses the wrapped lines. */
	#thinking = new Map<string, ThinkingCache>();
	/** Lines of the last render, so a load of earlier entries can keep the viewport where it was. */
	lastHeight = 0;

	constructor(source: () => TranscriptSource) {
		this.#source = source;
	}

	invalidate(): void {
		for (const markdown of this.#markdown.values()) markdown.invalidate();
	}

	render(width: number): string[] {
		const { rows, hasEarlier, expanded, frame } = this.#source();
		const now = Date.now();
		const lines: string[] = [];
		if (hasEarlier)
			lines.push(theme.dim(truncateToWidth("  ↑ earlier messages load when you scroll to the top", width)));
		const used = new Map<string, Markdown>();
		const usedThinking = new Map<string, ThinkingCache>();
		let previous: FeedRow["kind"] | undefined;
		for (const row of rows) {
			if (previous !== undefined && !(row.kind === "tool" && (previous === "tool" || previous === "thinking"))) {
				lines.push("");
			}
			previous = row.kind;
			switch (row.kind) {
				case "user":
					lines.push(...userLines(row.text, row.images, width));
					break;
				case "assistant": {
					const markdown =
						this.#markdown.get(row.key) ??
						new Markdown("", 0, 0, markdownTheme, undefined, { transform: mermaidTransform });
					markdown.setText(row.text);
					used.set(row.key, markdown);
					lines.push(...markdown.render(width));
					break;
				}
				case "thinking":
					if (expanded) lines.push(...prefixed(theme.dim("∴ "), "  ", row.text, width, theme.muted));
					else lines.push(...this.#collapsedThinking(row, width, usedThinking));
					break;
				case "tool": {
					const summary = toolSummary(row.cell, width, now, frame);
					lines.push(`${TONES[summary.tone](summary.marker)} ${summaryText(row.cell.name, summary, theme.text)}`);
					if (expanded) lines.push(...expandedCell(row.cell, width, now, frame));
					break;
				}
				case "agent": {
					lines.push(truncateToWidth(`${theme.accent("↩ ")}${theme.bold(theme.text(row.title))}`, width, "…"));
					const text = row.text.split("\n");
					const shown = expanded ? text : text.slice(0, AGENT_LINES);
					lines.push(...prefixed("  ", "  ", linkifyText(shown.join("\n")), width, theme.muted));
					if (shown.length < text.length) lines.push(theme.dim(`  … ${text.length - shown.length} more lines`));
					break;
				}
				case "job":
					lines.push(...jobLines(row, width, expanded));
					break;
				case "cell":
					lines.push(...cellLines(row, width, expanded));
					break;
				case "notice":
					lines.push(...warningBox(row.message, width));
					break;
				case "info":
					lines.push(...prefixed(theme.muted("· "), "  ", row.message, width, theme.muted));
					break;
				case "queued":
					lines.push(
						...prefixed(
							theme.muted("› "),
							"  ",
							`${row.text} (${row.mode === "steer" ? "steering, read after this step" : "queued"})`,
							width,
							theme.muted,
						),
					);
					break;
			}
		}
		this.#markdown = used;
		this.#thinking = usedThinking;
		this.lastHeight = lines.length;
		return lines;
	}

	/** `row`'s collapsed lines at `width`, reused while its key, width and text are unchanged. */
	#collapsedThinking(row: ThinkingRow, width: number, used: Map<string, ThinkingCache>): readonly string[] {
		const cached = this.#thinking.get(row.key);
		const entry =
			cached !== undefined && cached.width === width && cached.text === row.text
				? cached
				: { width, text: row.text, lines: collapsedThinking(row.text, width) };
		used.set(row.key, entry);
		return entry.lines;
	}
}

/** The wrapped lines of a collapsed thinking row, kept while its key, width and text stay the same. */
type ThinkingCache = { readonly width: number; readonly text: string; readonly lines: readonly string[] };

type ThinkingRow = Extract<FeedRow, { kind: "thinking" }>;

/** Lines of an agent's result or message shown before the transcript is expanded. */
const AGENT_LINES = 6;

const THINKING_LINES = 3;

/** `∴ thinking · <text>` in at most three wrapped lines (whitespace runs as one space), the last cut with `…`; reads
 * no more of a long text than fills them. */
function collapsedThinking(text: string, width: number): string[] {
	const room = Math.max(1, width) * (THINKING_LINES + 2);
	const wrapped = wrapTextWithAnsi(`∴ thinking · ${flattenedPrefix(text, room)}`, Math.max(1, width));
	const shown = wrapped.slice(0, THINKING_LINES);
	if (wrapped.length > THINKING_LINES) {
		shown[THINKING_LINES - 1] = truncateToWidth(
			`${shown[THINKING_LINES - 1]} ${wrapped[THINKING_LINES] ?? ""}`,
			width,
			"…",
		);
	}
	return shown.map((line) => theme.muted(line));
}

/** At most `max` characters of `text` with whitespace runs collapsed to one space and the start trimmed. */
function flattenedPrefix(text: string, max: number): string {
	let out = "";
	let space = false;
	for (const char of text) {
		if (/\s/.test(char)) {
			space = out !== "";
			continue;
		}
		if (space) {
			out += " ";
			space = false;
		}
		out += char;
		if (out.length >= max) break;
	}
	return out;
}

const JOB_STATUS: Readonly<Record<JobRow["status"], Paint>> = {
	done: theme.success,
	failed: theme.error,
	lost: theme.error,
	cancelled: theme.warning,
};

/**
 * A finished job: `↩ job <id> · <status>[ · exit N]` on one line; expanded, its command and the output tail too.
 */
function jobLines(row: JobRow, width: number, expanded: boolean): string[] {
	const failed = row.exitCode !== undefined && row.exitCode !== 0;
	const status = (failed ? theme.error : JOB_STATUS[row.status])(
		`${row.status}${row.exitCode === undefined ? "" : ` · exit ${row.exitCode}`}`,
	);
	const header = truncateToWidth(
		`${jobColor(row.id)(`↩ job ${row.id}`)}${theme.dim(" · ")}${status}${queuedMark(row)}`,
		width,
		"…",
	);
	if (!expanded) return [header];
	const lines = [header, ...prefixed("  $ ", "    ", row.command, width, theme.muted)];
	const output = row.output.replace(/\s+$/, "");
	if (output !== "") lines.push(...prefixed("  ", "  ", output, width, theme.muted));
	return lines;
}

const CELL_STATUS: Readonly<Record<CellRow["status"], Paint>> = {
	ok: theme.success,
	error: theme.error,
	interrupted: theme.warning,
	lost: theme.error,
};

/** A detached cell's end: `↩ cell 67 · ok` on one line; expanded, its first code line and its output too. */
function cellLines(row: CellRow, width: number, expanded: boolean): string[] {
	const status = CELL_STATUS[row.status](row.status);
	const header = truncateToWidth(
		`${theme.python(`↩ cell ${row.cell}`)}${theme.dim(" · ")}${status}${queuedMark(row)}`,
		width,
		"…",
	);
	if (!expanded) return [header];
	const lines = [header, ...prefixed(`  ${theme.python("│")} `, "    ", row.code, width, theme.muted)];
	const output = row.output.replace(/\s+$/, "");
	if (output !== "") lines.push(...prefixed("  ", "  ", output, width, theme.muted));
	return lines;
}

/** ` (queued)` for a result still waiting in the inbox for the turn that reads it. */
function queuedMark(row: { readonly queued?: true }): string {
	return row.queued === true ? theme.muted(" (queued)") : "";
}

function prefixed(first: string, rest: string, text: string, width: number, paint: Paint): string[] {
	const inner = Math.max(1, width - visibleWidth(first));
	return wrapTextWithAnsi(text, inner).map((line, index) => `${index === 0 ? first : rest}${paint(line)}`);
}

/** A user message on the prompt background, each line padded to the full width so the band is even. */
function userLines(text: string, images: readonly string[], width: number): string[] {
	const inner = Math.max(1, width - 1);
	return prefixed(theme.accent(" › "), "   ", linkifyText(userText(text, images)), inner, (line) => line).map((line) =>
		theme.prompt(`${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))}`),
	);
}

const IMAGE_TOKEN = /\[image #(\d+)\]/g;

/**
 * A user message's text, with each `[image #N]` naming one of its images muted as `[image #N · png · 1280×800]`;
 * images no token names follow on a line of their own.
 */
function userText(text: string, images: readonly string[]): string {
	const named = new Set<number>();
	const label = (n: number) => theme.muted(`[image #${n} · ${images[n - 1]}]`);
	// Painted line by line, so each wrapped line starts in its color.
	const painted = text.split("\n").map((line) => {
		let out = "";
		let from = 0;
		for (const match of line.matchAll(IMAGE_TOKEN)) {
			const n = Number(match[1]);
			if (images[n - 1] === undefined) continue;
			named.add(n);
			out += theme.text(line.slice(from, match.index)) + label(n);
			from = match.index + match[0].length;
		}
		return out + theme.text(line.slice(from));
	});
	const unnamed = images.flatMap((_, index) => (named.has(index + 1) ? [] : [label(index + 1)]));
	return [...painted, ...(unnamed.length === 0 ? [] : [unnamed.join(" ")])].join("\n");
}

// A python cell shows its code where other calls show their arguments, and the calls it made after its output.
function expandedCell(cell: ToolCell, width: number, now: number, frame: number): string[] {
	const { args, output } = cell;
	const source = cell.name === "python" && typeof args.code === "string" ? args.code : JSON.stringify(args, null, 2);
	const lines = source
		.split("\n")
		.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 4)))
		.map((line) => `  ${(cell.name === "python" ? theme.python : theme.dim)("│")} ${theme.muted(line)}`);
	const tail = (output ?? "").replace(/\s+$/, "").split("\n");
	if (tail.length > 0 && tail[0] !== "") {
		const shown = tail.slice(-OUTPUT_TAIL_LINES);
		if (tail.length > shown.length) lines.push(`  ${theme.dim(`┆ … ${tail.length - shown.length} earlier lines`)}`);
		for (const line of shown) lines.push(`  ${theme.dim("┆")} ${truncateToWidth(line, Math.max(1, width - 4), "…")}`);
	}
	for (const nested of cell.nested ?? []) {
		const summary = toolSummary(nested, Math.max(1, width - 4), now, frame);
		lines.push(
			`  ${theme.dim("↳")} ${TONES[summary.tone](summary.marker)} ${summaryText(nested.name, summary, theme.muted)}`,
		);
	}
	return lines;
}

function warningBox(message: string, width: number): string[] {
	const inner = Math.max(1, width - 4);
	const body = wrapTextWithAnsi(`⚠ ${message}`, inner).map(
		(line) =>
			`${theme.warning("│")} ${theme.warning(line)}${" ".repeat(Math.max(0, inner - visibleWidth(line)))} ${theme.warning("│")}`,
	);
	const rule = "─".repeat(Math.max(0, width - 2));
	return [theme.warning(`╭${rule}╮`), ...body, theme.warning(`╰${rule}╯`)];
}
