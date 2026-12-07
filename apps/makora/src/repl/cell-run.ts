// One cell's attachment to its tool call: while attached, its host requests go through the tool call and its waits
// end on a user steer; once it outlives its detach delay, it detaches and the session answers it (`detached-calls.ts`).
import { BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/chord/context";
import type { Harness, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { HostRequest } from "../kernel/protocol.ts";
import type { CellHost } from "./cells.ts";
import type { PythonDetails } from "./details.ts";
import { type SteerWatch, type UserSteers, watchSteers } from "./steers.ts";

/** What a cell's attachment reads of the session: its detached cells and its user steers. */
export type CellRunOptions = { readonly cells: CellHost; readonly steers: UserSteers };

/**
 * One cell's attachment to its tool call. While attached its host requests go through the tool call and its waits end
 * on a user steer; once detached the session answers them. It detaches only between calls through the tool call:
 * Durable aborts nested calls the call leaves running when it returns.
 */
export class CellRun {
	readonly #api: ToolExecutionApi<PythonDetails>;
	readonly #options: CellRunOptions;
	readonly #cancel: () => void;
	readonly #watches = new Set<SteerWatch>();
	readonly #unlink: () => void;
	#inFlight = 0;
	#idle: (() => void) | undefined;
	#detached = false;
	/** The cell's own context: the session's, so the cell outlives its tool call, cancelled with it only while attached. */
	readonly context: Context;

	constructor(api: ToolExecutionApi<PythonDetails>, options: CellRunOptions, callContext: Context) {
		this.#api = api;
		this.#options = options;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		this.context = context;
		this.#cancel = cancel;
		const onAbort = (): void => {
			if (!this.#detached) this.#cancel();
		};
		callContext.abortSignal?.addEventListener("abort", onAbort, { once: true });
		if (callContext.abortSignal?.aborted) onAbort();
		this.#unlink = () => callContext.abortSignal?.removeEventListener("abort", onAbort);
	}

	get detached(): boolean {
		return this.#detached;
	}

	/** The session's harness, for the calls of a detached cell. */
	harness(): Harness {
		const harness = this.#options.cells.harness;
		if (harness === undefined) throw new Error("the session is not open");
		return harness;
	}

	/** Answer a request through the tool call, counted so a detach waits for it. */
	async attached<T>(request: HostRequest, answer: () => Promise<T>): Promise<T> {
		// A `bash()` runs on the session's jobs, not through the tool call, so it never holds the detach back.
		if (request.method === "job") return answer();
		this.#inFlight++;
		try {
			return await answer();
		} finally {
			this.#inFlight--;
			if (this.#inFlight === 0) this.#idle?.();
		}
	}

	/** A watch for a user steer while attached; once detached, a watch that never fires: no turn waits on the cell. */
	async watch(): Promise<SteerWatch> {
		if (this.#detached) return { signal: new AbortController().signal, stop: () => {} };
		const watch = await watchSteers(this.#options.steers, this.#api, this.#api.conversationId, this.context);
		this.#watches.add(watch);
		return {
			signal: watch.signal,
			stop: () => {
				this.#watches.delete(watch);
				watch.stop();
			},
		};
	}

	/** Wait for `execution` up to `delayMs`, then for the calls in flight to end: `ended`, or `detached` from then on. */
	async until(execution: Promise<unknown>, delayMs: number): Promise<"ended" | "detached"> {
		let timer: NodeJS.Timeout | undefined;
		const delay = new Promise<"delay">((resolve) => {
			timer = setTimeout(() => resolve("delay"), delayMs);
		});
		const ended = execution.then(
			() => "ended" as const,
			() => "ended" as const,
		);
		try {
			if ((await Promise.race([ended, delay])) === "ended") return "ended";
			while (this.#inFlight > 0) {
				const idle = new Promise<"idle">((resolve) => {
					this.#idle = () => resolve("idle");
				});
				if ((await Promise.race([ended, idle])) === "ended") return "ended";
			}
			this.#detach();
			return "detached";
		} finally {
			clearTimeout(timer);
			this.#idle = undefined;
			this.#unlink();
		}
	}

	#detach(): void {
		this.#detached = true;
		for (const watch of this.#watches) watch.stop();
		this.#watches.clear();
	}
}
