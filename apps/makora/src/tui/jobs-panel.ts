// The jobs panel: the shown conversation's detached cells and running background jobs, drawn above the dock.
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { CellRecord } from "../repl/cells.ts";
import type { JobRecord } from "../repl/jobs.ts";
import { SPINNER } from "../tool-cell.ts";
import { formatElapsed } from "./bars.ts";
import type { SessionFeed } from "./session-feed.ts";
import { jobColor, theme } from "./theme.ts";

/** What the panel draws; read at each render. */
export interface JobsSource {
	readonly jobs: readonly JobRecord[];
	/** Detached cells still running; listed before the jobs. */
	readonly cells: readonly CellRecord[];
	/** The last non-empty line job `id` printed so far. */
	readonly lastLine: (id: string) => string;
	readonly now: number;
	/** Animation frame of the spinners. */
	readonly frame: number;
}

/** The source of a panel showing `feed()`'s running jobs, drawn at animation frame `frame()`. */
export function feedJobs(feed: () => SessionFeed | undefined, frame: () => number): () => JobsSource {
	return () => {
		const shown = feed();
		return {
			jobs: shown?.state.jobs ?? [],
			cells: shown?.state.cells ?? [],
			lastLine: (id) => lastOutputLine(shown?.session.jobs.outputSoFar(id).output ?? ""),
			now: Date.now(),
			frame: frame(),
		};
	};
}

const MAX_JOBS = 4;

/** Two lines per running job (its id, elapsed time and command, then its last output line); nothing when none run. */
export class JobsPanel implements Component {
	readonly #source: () => JobsSource;

	constructor(source: () => JobsSource) {
		this.#source = source;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { jobs, cells, lastLine, now, frame } = this.#source();
		const rows = [
			...cells.map((cell) => cellLines(cell, now, frame, width)),
			...jobs.map((job) => jobLines(job, lastLine(job.id), now, frame, width)),
		];
		const lines = rows.slice(0, MAX_JOBS).flat();
		if (rows.length > MAX_JOBS) lines.push(theme.dim(`… ${rows.length - MAX_JOBS} more`));
		return lines;
	}
}

function cellLines(cell: CellRecord, now: number, frame: number, width: number): string[] {
	const spinner = theme.python(SPINNER[frame % SPINNER.length] ?? "");
	const head = `${spinner} ${theme.python(`cell ${cell.cell}`)}${theme.dim(" · ")}${theme.muted(formatElapsed(now - cell.startedAt))}${theme.dim(" · ")}${theme.text(cell.code)}`;
	return [truncateToWidth(head, width, "…")];
}

function jobLines(job: JobRecord, last: string, now: number, frame: number, width: number): string[] {
	const color = jobColor(job.id);
	const spinner = color(SPINNER[frame % SPINNER.length] ?? "");
	const command = job.command.split("\n")[0] ?? "";
	const head = `${spinner} ${color(job.id)}${theme.dim(" · ")}${theme.muted(formatElapsed(now - job.startedAt))}${theme.dim(" · ")}${theme.text(command)}`;
	const lines = [truncateToWidth(head, width, "…")];
	if (last !== "") lines.push(truncateToWidth(theme.dim(`  └ ${last}`), width, "…"));
	return lines;
}

/** The last non-empty line of `output`, with surrounding whitespace removed. */
export function lastOutputLine(output: string): string {
	const lines = output.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim() ?? "";
		if (line !== "") return line;
	}
	return "";
}
