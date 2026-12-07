// Detached cells: a python cell still running after its tool call's detach delay goes on here, owned by the session
// rather than by the tool call that started it, and its conversation gets a `<cell_done>` input when it ends. The same
// pattern as background jobs (`jobs.ts`), one level up. Records of detached cells are kept in the session's
// `makora.cells` document, so after a crash a cell a previous process left running is reported lost.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Harness } from "@earendil-works/pi-durable";
import { admitInput, identityOf } from "../agents/family.ts";
import type { CellKernel, CellSnapshot, NestedCall } from "./details.ts";

/** How a detached cell ended, or that it was lost with the process that ran it. */
export type CellStatus = "ok" | "error" | "interrupted" | "lost";

/** A detached cell's life: running in the background, then ended one way. */
export type CellState =
	| { readonly kind: "detached" }
	| { readonly kind: "done"; readonly status: Exclude<CellStatus, "lost">; readonly at: number }
	| { readonly kind: "lost"; readonly at: number };

/** One detached cell, as the jobs panel, the transcript and the session's records see it. */
export type CellRecord = {
	/** `cell-<n>`, the cell's number in its conversation. */
	readonly id: string;
	readonly cell: number;
	readonly conversationId: ConversationId;
	/** The cell's first line of code. */
	readonly code: string;
	readonly startedAt: number;
	readonly state: CellState;
};

/** What a `<cell_done>` entry carries: how the cell ended, its result text, its calls and the snapshot it left. */
export type CellDoneData = {
	readonly id: string;
	readonly cell: number;
	readonly status: CellStatus;
	readonly code: string;
	readonly output: string;
	readonly calls?: NestedCall[];
	/** The kernel the cell ran in and the snapshot taken after it, so a restarted kernel restores past this cell. */
	readonly kernel?: CellKernel;
	readonly snapshot?: CellSnapshot;
};

/** How a detached cell ended, handed to the host by the code that ran it. */
export type CellEnd = Omit<CellDoneData, "id" | "cell" | "code" | "status"> & {
	readonly status: Exclude<CellStatus, "lost">;
};

/** Where a session keeps its cell records and how it tells a conversation, as `JobStore` does for jobs. */
export type CellStore = {
	save(record: CellRecord): Promise<void>;
	/** In one commit, write `record` and admit the `<cell_done>` input carrying `data`. */
	tell(record: CellRecord, data: CellDoneData): Promise<void>;
	/** The records that say detached. */
	detached(): Promise<CellRecord[]>;
};

/** `makora.cells`: the session's detached cells by conversation and cell, as they last stood. */
export const CellsDoc = defineDoc<{ cells: Record<string, CellRecord> }>({
	kind: "makora.cells",
	version: 1,
	scope: "session",
	initial: () => ({ cells: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

/** The entry kind of a `<cell_done>` input in a transcript. */
export const CELL_DONE_ENTRY = "makora.cell-done";

/** The detached cells of one session. */
export class CellHost {
	readonly #notify: (message: string) => void;
	readonly #live = new Map<string, CellRecord>();
	readonly #listeners = new Set<() => void>();
	#store: CellStore | undefined;
	#harness: Harness | undefined;
	// The session is closing: its kernels die with it, and their cells are reported lost by the next open instead.
	#closed = false;

	/** The cells of a session; `notify` tells the user what cannot be recorded or delivered. */
	constructor(notify: (message: string) => void) {
		this.#notify = notify;
	}

	/** Keep records in `store`, and answer detached cells' calls through `harness`, once the session is open. */
	attach(store: CellStore, harness: Harness): void {
		this.#store = store;
		this.#harness = harness;
	}

	/** The session's harness for detached cells' calls; undefined before the session is open. */
	get harness(): Harness | undefined {
		return this.#harness;
	}

	/** Call `listener` when a cell detaches or a detached cell ends; returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** The detached cells of `conversationId` still running, oldest first. */
	running(conversationId: ConversationId): CellRecord[] {
		return [...this.#live.values()].filter((record) => record.conversationId === conversationId);
	}

	/** Keep `record` as a detached cell until `ended` settles, then tell its conversation how it ended. */
	async detach(record: CellRecord, ended: Promise<CellEnd>): Promise<void> {
		this.#live.set(cellKey(record), record);
		this.#changed();
		await this.#save(record);
		void ended.then(
			(end) => this.#end(record, end),
			(error: unknown) =>
				this.#end(record, { status: "error", output: `the cell's end could not be read: ${messageOf(error)}` }),
		);
	}

	/** Report the cells a previous process left detached, each in the commit that records it as lost. */
	async reportLost(): Promise<void> {
		const store = this.#store;
		if (store === undefined) return;
		const left = await store.detached().catch((error: unknown) => {
			this.#notify(`Could not read the cell records: ${messageOf(error)}`);
			return [];
		});
		for (const record of left) {
			if (this.#live.has(cellKey(record))) continue;
			const lost: CellRecord = { ...record, state: { kind: "lost", at: Date.now() } };
			await this.#tell(lost, {
				id: record.id,
				cell: record.cell,
				status: "lost",
				code: record.code,
				output:
					"makora stopped while the cell ran in the background; its variables since the last snapshot are gone.",
			});
		}
	}

	/** Stop telling: the session is closing, and a cell it kills is left for the next open to report lost. */
	close(): void {
		this.#closed = true;
	}

	async #end(record: CellRecord, end: CellEnd): Promise<void> {
		if (this.#closed) return;
		const ended: CellRecord = { ...record, state: { kind: "done", status: end.status, at: Date.now() } };
		this.#live.delete(cellKey(record));
		this.#changed();
		await this.#tell(ended, { ...end, id: record.id, cell: record.cell, code: record.code });
	}

	async #tell(record: CellRecord, data: CellDoneData): Promise<void> {
		const store = this.#store;
		if (store === undefined) return;
		try {
			await store.tell(record, data);
		} catch (error) {
			this.#notify(`Cell ${record.cell} ended, but its conversation could not be told: ${messageOf(error)}`);
			await this.#save(record);
		}
	}

	async #save(record: CellRecord): Promise<void> {
		await this.#store?.save(record).catch((error: unknown) => {
			this.#notify(`Cell ${record.cell} could not be recorded (${messageOf(error)}); a restart will not report it.`);
		});
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}
}

/** The `<cell_done>` input a conversation gets when one of its detached cells ends. */
export function cellDoneText(data: CellDoneData): string {
	const calls = (data.calls ?? []).map((call) => `${call.isError ? "✗" : "✓"} ${call.name}`).join(", ");
	const lines = [data.output.trimEnd(), ...(calls === "" ? [] : [`Calls after the detach: ${calls}`])].filter(
		(line) => line !== "",
	);
	return `<cell_done id="${data.id}" status="${data.status}">\n${lines.join("\n")}\n</cell_done>`;
}

/**
 * The session's cell records, in its `makora.cells` document. A detached cell's end reaches its conversation in the
 * commit that records it, as a job's does (`jobStore` in `session.ts`).
 */
export function cellStore(harness: Harness): CellStore {
	return {
		save: (record) =>
			harness.commit(async (tx) => {
				(await tx.doc(CellsDoc)).cells[cellKey(record)] = record;
			}, BACKGROUND_CONTEXT),
		async tell(record, data) {
			const conversation = await harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
			if (conversation === undefined) throw new Error(`its conversation ${record.conversationId} is gone`);
			const self = await identityOf(harness, record.conversationId, BACKGROUND_CONTEXT);
			await harness.commit(async (tx) => {
				(await tx.doc(CellsDoc)).cells[cellKey(record)] = record;
				const input = {
					content: cellDoneText(data),
					entry: { kind: CELL_DONE_ENTRY, data },
					requestId: `cell-done:${record.conversationId}:${record.id}:${record.startedAt}`,
				};
				await admitInput(tx, { handle: conversation, self }, { ...input, from: "parent" }, "followUp");
			}, BACKGROUND_CONTEXT);
		},
		detached: async () =>
			Object.values((await harness.snapshot(CellsDoc, BACKGROUND_CONTEXT))?.cells ?? {}).filter(
				(record) => record.state.kind === "detached",
			),
	};
}

// Cell numbers count per conversation, and the records are the session's.
function cellKey(record: CellRecord): string {
	return `${record.conversationId}:${record.id}`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
