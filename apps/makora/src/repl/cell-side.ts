// The side-kernel half of a python cell: opening the side kernel for a cell while another cell is detached, and, when
// the detached cell ends, merging the side kernel back and snapshotting the merged kernel.
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Kernel, KernelOutcome } from "../kernel/kernel.ts";
import type { ExecuteResult } from "../kernel/protocol.ts";
import { type finishCell, snapshotNow } from "./cell-end.ts";
import type { CellOutput } from "./cell-output.ts";
import type { CellEnd } from "./cells.ts";
import type { CellSnapshot } from "./details.ts";
import type { LokiSession } from "./loki.ts";
import type { PythonToolOptions } from "./python-tool.ts";
import { type CellRoute, type MergeReport, mergeLines, type SideKernels } from "./side-kernel.ts";

/** What the python tool keeps per session: each kernel's last snapshot, Loki's checks and the side kernels. */
export type ToolState = {
	readonly latest: Map<ConversationId, CellSnapshot>;
	/** The side kernel's last snapshot, per conversation, while it runs. */
	readonly sideLatest: Map<ConversationId, CellSnapshot>;
	readonly loki: LokiSession;
	readonly sides: SideKernels;
};

/** The conversation's side kernel, restored from the snapshot the detached cell started from on its first cell. */
export async function openSideKernel(
	route: Extract<CellRoute, { kind: "side" }>,
	cwd: string,
	options: PythonToolOptions,
	state: ToolState,
	conversationId: ConversationId,
	context: Context,
	output: CellOutput,
): Promise<Kernel> {
	const { kernel, fresh } = await options.kernels.acquireSide(conversationId, cwd, context);
	if (!fresh) return kernel;
	const policy = options.snapshots;
	if (route.base !== undefined && policy.kind === "session") {
		const restored = await kernel.restore(policy.blobDir, route.base);
		if (restored.kind === "died") throw new Error("the side kernel died while restoring the snapshot");
	}
	const own = await snapshotNow(kernel, options, undefined);
	state.sides.started(conversationId, own);
	if (own !== undefined) state.sideLatest.set(conversationId, own);
	output.notice(
		`Cell ${route.cell} still runs in the background, so this cell runs in a side kernel with the variables from before it. When cell ${route.cell} ends, this kernel's changes merge back; a variable both changed keeps cell ${route.cell}'s value and the side's goes to side_conflicts.`,
	);
	return kernel;
}

/**
 * The detached cell ended: finish it as a cell, then merge the side kernel into its kernel and snapshot the result, so
 * the `<cell_done>` carries the merged variables and a restart restores them.
 */
export async function endDetached(
	outcome: KernelOutcome<ExecuteResult>,
	cell: number,
	kernel: Kernel,
	finish: (outcome: KernelOutcome<ExecuteResult>) => ReturnType<typeof finishCell>,
	options: PythonToolOptions,
	state: ToolState,
	conversationId: ConversationId,
): Promise<CellEnd> {
	const ended = await finish(outcome);
	const merge = await mergeSide(
		outcome.kind === "died",
		ended.details.snapshot,
		kernel,
		options,
		state,
		conversationId,
	);
	state.sideLatest.delete(conversationId);
	const merged =
		merge.kind === "merged" ? await snapshotNow(kernel, options, state.latest.get(conversationId)) : undefined;
	if (merged !== undefined) state.latest.set(conversationId, merged);
	const snapshot = merged ?? ended.details.snapshot;
	const lines = mergeLines(merge, cell);
	return {
		status: outcome.kind === "died" ? "error" : outcome.value.status,
		output: [contentText(ended.content), ...lines].join("\n"),
		kernel: ended.details.kernel,
		...(ended.details.calls === undefined ? {} : { calls: ended.details.calls }),
		...(snapshot === undefined ? {} : { snapshot }),
	};
}

/** Merge the side kernel into `kernel`, or, after a kernel death or with snapshots off, stop it and merge nothing. */
async function mergeSide(
	died: boolean,
	mainAfter: CellSnapshot | undefined,
	kernel: Kernel,
	options: PythonToolOptions,
	state: ToolState,
	conversationId: ConversationId,
): Promise<MergeReport> {
	const policy = options.snapshots;
	if (died || policy.kind === "off") {
		await state.sides.abandon(conversationId);
		return { kind: "none" };
	}
	return state.sides.merge(conversationId, kernel, async () => {
		const side = await options.kernels.side(conversationId);
		const sideAfter =
			side === undefined ? undefined : await snapshotNow(side, options, state.sideLatest.get(conversationId));
		return { blobDir: policy.blobDir, mainAfter, sideAfter };
	});
}

function contentText(content: Awaited<ReturnType<typeof finishCell>>["content"]): string {
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
