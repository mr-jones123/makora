// Side kernels: while a conversation's kernel runs a detached cell, its next cells run in a second kernel restored from
// the snapshot the detached cell started from. When the detached cell ends, the side kernel's changes merge back into
// the main kernel (`side-merge.ts` plans which), and the side kernel stops.
import type { ConversationId } from "@earendil-works/pi-durable";
import { describeExit, type Kernel } from "../kernel/kernel.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { SnapshotManifest } from "../kernel/protocol.ts";
import type { CellSnapshot } from "./details.ts";
import { planMerge } from "./side-merge.ts";

/** Where a conversation's next cell runs. */
export type CellRoute =
	| { readonly kind: "main" }
	/**
	 * In the side kernel, which starts from `base` (none: empty) while cell `cell` holds the main kernel. `release` ends
	 * the cell's claim, which the merge waits for.
	 */
	| { readonly kind: "side"; readonly cell: number; readonly base: CellSnapshot | undefined; release(): void }
	/** Snapshots are off, so no side kernel can start or merge back: the cell is refused while `cell` runs. */
	| { readonly kind: "busy"; readonly cell: number };

/** What a merge did, for the detached cell's `<cell_done>`. */
export type MergeReport =
	| { readonly kind: "none" }
	| {
			readonly kind: "merged";
			readonly merged: readonly string[];
			readonly conflicts: readonly string[];
			readonly failed: readonly { readonly name: string; readonly reason: string }[];
	  }
	| { readonly kind: "failed"; readonly reason: string };

/**
 * The snapshots taken once the detached cell ended. A pickle differs between processes, so each kernel is compared
 * only with itself: the main kernel's `base` (before its detached cell) with `mainAfter`, the side kernel's snapshot
 * right after its restore with `sideAfter`, its last cell's.
 */
export type MergeSnapshots = {
	readonly blobDir: string;
	readonly mainAfter: CellSnapshot | undefined;
	readonly sideAfter: CellSnapshot | undefined;
};

type Occupied = {
	readonly cell: number;
	readonly base: CellSnapshot | undefined;
	/** The side kernel's snapshot right after its restore; undefined until it started. */
	sideBefore: CellSnapshot | undefined;
	/** Side cells routed and not yet ended: the merge waits for them. */
	readonly claims: Set<Promise<void>>;
	/** Set once the detached cell ended: new cells wait for it, then go to the main kernel. */
	merging: Promise<MergeReport> | undefined;
};

const EMPTY: SnapshotManifest = { python: "", dill: "", imports: [], vars: {}, dropped: [] };

/** The side kernels of one session's python tool. */
export class SideKernels {
	readonly #kernels: KernelManager;
	readonly #snapshotsOn: () => boolean;
	readonly #occupied = new Map<ConversationId, Occupied>();

	constructor(kernels: KernelManager, snapshotsOn: () => boolean) {
		this.#kernels = kernels;
		this.#snapshotsOn = snapshotsOn;
	}

	/** The main kernel of `conversationId` runs detached cell `cell`, which started after snapshot `base`. */
	occupy(conversationId: ConversationId, cell: number, base: CellSnapshot | undefined): void {
		this.#occupied.set(conversationId, { cell, base, sideBefore: undefined, claims: new Set(), merging: undefined });
	}

	/** Where the conversation's next cell runs; a merge in progress is waited for, and then it is the main kernel. */
	async route(conversationId: ConversationId): Promise<CellRoute> {
		const occupied = this.#occupied.get(conversationId);
		if (occupied === undefined) return { kind: "main" };
		if (occupied.merging !== undefined) {
			await occupied.merging;
			return this.route(conversationId);
		}
		if (!this.#snapshotsOn()) return { kind: "busy", cell: occupied.cell };
		// Claimed in the same tick as the check above, so no merge can start between them.
		const claim = Promise.withResolvers<void>();
		occupied.claims.add(claim.promise);
		const release = (): void => {
			occupied.claims.delete(claim.promise);
			claim.resolve();
		};
		return { kind: "side", cell: occupied.cell, base: occupied.base, release };
	}

	/** The side kernel of `conversationId` started, and `snapshot` is its state right after its restore. */
	started(conversationId: ConversationId, snapshot: CellSnapshot | undefined): void {
		const occupied = this.#occupied.get(conversationId);
		if (occupied !== undefined) occupied.sideBefore = snapshot;
	}

	/**
	 * The detached cell ended: once the side cells routed so far have ended, merge the side kernel's changes into `main`
	 * and stop the side kernel. The conversation's cells go to the main kernel from then on, merged or not.
	 */
	async merge(
		conversationId: ConversationId,
		main: Kernel,
		snapshots: () => Promise<MergeSnapshots>,
	): Promise<MergeReport> {
		const occupied = this.#occupied.get(conversationId);
		if (occupied === undefined) return { kind: "none" };
		const merging = this.#merge(conversationId, occupied, main, snapshots);
		occupied.merging = merging;
		try {
			return await merging;
		} finally {
			this.#occupied.delete(conversationId);
		}
	}

	/** The detached cell ended without a snapshot to merge from: stop the side kernel once its cells end, merging nothing. */
	async abandon(conversationId: ConversationId): Promise<void> {
		const occupied = this.#occupied.get(conversationId);
		if (occupied === undefined) return;
		const abandoning = Promise.all(occupied.claims).then(async (): Promise<MergeReport> => {
			await this.#kernels.stopSide(conversationId);
			return { kind: "none" };
		});
		occupied.merging = abandoning;
		try {
			await abandoning;
		} finally {
			this.#occupied.delete(conversationId);
		}
	}

	async #merge(
		conversationId: ConversationId,
		occupied: Occupied,
		main: Kernel,
		snapshots: () => Promise<MergeSnapshots>,
	): Promise<MergeReport> {
		await Promise.all(occupied.claims);
		const side = await this.#kernels.side(conversationId);
		if (side === undefined) return { kind: "none" };
		try {
			const saved = await snapshots();
			if (occupied.sideBefore === undefined || saved.sideAfter === undefined) {
				return { kind: "failed", reason: "the side kernel left no snapshot" };
			}
			if (saved.mainAfter === undefined) return { kind: "failed", reason: "the main kernel left no snapshot" };
			const plan = planMerge(
				{ before: occupied.base ?? EMPTY, after: saved.mainAfter },
				{ before: occupied.sideBefore, after: saved.sideAfter },
			);
			const outcome = await main.merge(saved.blobDir, plan);
			if (outcome.kind === "died") {
				return { kind: "failed", reason: `the kernel died while merging (${describeExit(outcome.exit)})` };
			}
			const { merged, conflicts, failed } = outcome.value;
			return { kind: "merged", merged, conflicts, failed };
		} finally {
			await this.#kernels.stopSide(conversationId);
		}
	}
}

/** The lines a `<cell_done>` adds about the merge. */
export function mergeLines(report: MergeReport, cell: number): string[] {
	switch (report.kind) {
		case "none":
			return [];
		case "failed":
			return [
				`The side kernel's variables were not merged: ${report.reason}. Cells now run in cell ${cell}'s kernel.`,
			];
		case "merged": {
			const lines = [
				`Merged from the side kernel: ${report.merged.length === 0 ? "nothing changed" : report.merged.join(", ")}.`,
			];
			if (report.conflicts.length > 0) {
				lines.push(
					`Changed in both kernels: ${report.conflicts.join(", ")}. Each keeps cell ${cell}'s value; the side kernel's is in side_conflicts[name].`,
				);
			}
			if (report.failed.length > 0) {
				lines.push(`Not merged: ${report.failed.map((each) => `${each.name} (${each.reason})`).join(", ")}.`);
			}
			return lines;
		}
	}
}
