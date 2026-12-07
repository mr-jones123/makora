// The end of a cell, attached or detached: the snapshot and tree it leaves, its result text for the model, and the
// details the transcript reads.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describeExit, type Kernel, type KernelOutcome } from "../kernel/kernel.ts";
import type { ExecuteResult, SnapshotManifest } from "../kernel/protocol.ts";
import type { CallLog } from "./call-log.ts";
import type { CellOutput } from "./cell-output.ts";
import { type CellKernel, type CellSnapshot, type PythonDetails, variableCount } from "./details.ts";
import { captureTree } from "./git-tree.ts";
import { type CellJobs, startedJobs } from "./job-calls.ts";
import type { LokiCell } from "./loki.ts";
import type { PythonToolOptions } from "./python-tool.ts";
import type { SecretMasker } from "./secrets.ts";

/** A variable whose pickle is larger is dropped from the snapshot as `over_cap`. */
export const MAX_VARIABLE_BYTES = 64 * 1024 * 1024;

/** What a cell's end needs: its kernel and number, how it ended, and what it wrote and called meanwhile. */
export type CellEnding = {
	readonly kernel: Kernel;
	readonly cell: number;
	readonly base: CellKernel;
	readonly outcome: KernelOutcome<ExecuteResult>;
	readonly output: CellOutput;
	readonly calls: CallLog;
	readonly guard: LokiCell;
	readonly jobs: CellJobs;
	readonly masker: SecretMasker;
};

/** A cell's result, attached or detached: its text for the model, whether it failed, and its details. */
export async function finishCell(
	ending: CellEnding,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	conversationId: ConversationId,
): Promise<{ content: ToolResultMessage["content"]; isError: boolean; details: PythonDetails }> {
	const { kernel, cell, base, outcome, output, calls, guard, jobs, masker } = ending;
	await guard.finish();
	if (outcome.kind === "died") {
		const crash = outcome.stderr.trim();
		const text = `kernel died (${describeExit(outcome.exit)}) during cell ${cell}${crash ? `\n${tail(crash, 2_000)}` : ""}`;
		return {
			content: output.result(text, guard.notes),
			isError: true,
			details: { kernel: base, ...calls.details(), ...guards(masker, guard), ...startedJobs(jobs) },
		};
	}
	const result = outcome.value;
	options.kernels.report(conversationId, { peakRssBytes: result.maxRssBytes });
	const saved = await saveCell(kernel, cell, options, latest, conversationId);
	const files = calls.written.map((path) => resolve(kernel.cwd, path));
	// A memory that cannot be read costs the pointers, never the cell: the note says so.
	const pointed = await options
		.pointers(kernel.cwd, files, conversationId)
		.catch((error: unknown) => [
			`[memory] could not look up the claims about the files this cell changed: ${error instanceof Error ? error.message : String(error)}`,
		]);
	return {
		content: output.result(describeResult(cell, result, saved.problem), [...guard.notes, ...pointed]),
		isError: result.status !== "ok",
		details: {
			kernel: saved.tree === undefined ? base : { ...base, tree: saved.tree },
			...(saved.snapshot === undefined ? {} : { snapshot: saved.snapshot }),
			...calls.details(),
			...guards(masker, guard),
			...startedJobs(jobs),
			...(result.status === "interrupted" ? { interrupted: true } : {}),
		},
	};
}

/** The cell's guard counts for its details; left out when nothing was masked, refused or noted. */
export function guards(masker: SecretMasker, loki: LokiCell): Pick<PythonDetails, "guards"> {
	const counts = {
		...(masker.masked === 0 ? {} : { secretsMasked: masker.masked }),
		...(loki.refused === 0 ? {} : { lokiRefused: loki.refused }),
		...(loki.notes.length === 0 ? {} : { lokiNotes: loki.notes.length }),
	};
	return Object.keys(counts).length === 0 ? {} : { guards: counts };
}

/**
 * Snapshot `kernel` as it stands, for later comparison with itself: a pickle differs between processes, so a kernel
 * restored from another process's snapshot needs one of its own. Undefined when snapshots are off or the kernel died.
 */
export async function snapshotNow(
	kernel: Kernel,
	options: Pick<PythonToolOptions, "snapshots">,
	previous: CellSnapshot | undefined,
): Promise<CellSnapshot | undefined> {
	const policy = options.snapshots;
	if (policy.kind === "off" || !policy.enabled()) return undefined;
	const outcome = await kernel.snapshot(policy.blobDir, previous, MAX_VARIABLE_BYTES);
	if (outcome.kind === "died") return undefined;
	// The kernel's manifest is parsed JSON; the protocol types it with readonly arrays, which are not JsonValue.
	const manifest = outcome.value as JsonRepresentation<SnapshotManifest>;
	return {
		id: `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}`,
		...(previous === undefined ? {} : { parent: previous.id }),
		...manifest,
	};
}

/** What the end of a cell saved: its snapshot and tree when snapshots are on, or why not. */
type SavedCell = { readonly snapshot?: CellSnapshot; readonly tree?: string; readonly problem?: string };

export async function saveCell(
	kernel: Kernel,
	cell: number,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	conversationId: ConversationId,
): Promise<SavedCell> {
	const policy = options.snapshots;
	if (policy.kind === "off" || !policy.enabled()) {
		options.kernels.report(conversationId, { state: "running" });
		return {};
	}
	// Blobs and the tree are written before the result that references them is committed.
	const snapshot = await snapshotNow(kernel, options, latest.get(conversationId));
	if (snapshot === undefined) return { problem: `the kernel died while saving the snapshot of cell ${cell}` };
	latest.set(conversationId, snapshot);
	options.kernels.report(conversationId, {
		state: "running",
		variables: variableCount(snapshot),
		snapshotCell: cell,
	});
	// The tree is a hint for the restore notice; a folder outside git, or a git error, leaves the cell without one.
	const tree = await captureTree(kernel.cwd, `refs/makora/${policy.sessionId}/${conversationId}`).catch(
		() => undefined,
	);
	return tree === undefined ? { snapshot } : { snapshot, tree };
}

function describeResult(cell: number, result: ExecuteResult, problem: string | undefined): string {
	const parts: string[] = [];
	if (result.value !== undefined) parts.push(`Out: ${tail(result.value, 4_000)}`);
	if (result.status === "interrupted") parts.push(`cell ${cell} ${result.error?.message ?? "interrupted"}`);
	if (result.error !== undefined) parts.push(tail(result.error.traceback.trimEnd(), 8_000));
	if (problem !== undefined) parts.push(problem);
	return parts.join("\n");
}

export function tail(text: string, max: number): string {
	return text.length <= max ? text : `[${text.length - max} characters omitted]${text.slice(-max)}`;
}
