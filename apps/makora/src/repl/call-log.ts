// The nested calls of one cell, as its result's details list them: their arguments masked and cut to previews, and
// the check Loki makes before a write or a shell command runs, recorded as a failed call when it refuses.
import type { JsonObject } from "@earendil-works/pi-durable";
import { MAX_RECORDED_CALLS, type NestedCall, type PythonDetails } from "./details.ts";
import type { LokiCell } from "./loki.ts";
import type { PlanGuard } from "./plan-mode.ts";
import type { SecretMasker } from "./secrets.ts";

/** How a recorded call ended. */
export type CallResult = { readonly isError: boolean; readonly durationMs?: number };

/** The nested calls of one cell, for its result's details, with their arguments masked and cut to previews. */
export class CallLog {
	readonly #masker: SecretMasker;
	readonly #calls: NestedCall[] = [];
	readonly #written: string[] = [];
	#more = 0;

	constructor(masker: SecretMasker) {
		this.#masker = masker;
	}

	/** The paths the cell's `write()` and `edit()` calls changed, as the cell gave them. */
	get written(): readonly string[] {
		return this.#written;
	}

	wrote(path: string): void {
		this.#written.push(path);
	}

	/** How many calls the cell has recorded, listed or not. */
	get size(): number {
		return this.#calls.length + this.#more;
	}

	/** `args` as a recorded call keeps them: masked and cut to previews. */
	preview(args: JsonObject): JsonObject {
		return preview(this.#masker.maskJson(args));
	}

	add(name: string, args: JsonObject, result: CallResult): void {
		this.record(name, this.preview(args), result);
	}

	/** Record a call whose arguments are already a `preview`, so they are masked and counted once. */
	record(name: string, preview: JsonObject, result: CallResult): void {
		if (this.#calls.length >= MAX_RECORDED_CALLS) {
			this.#more++;
			return;
		}
		this.#calls.push({
			name,
			args: preview,
			isError: result.isError,
			...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
		});
	}

	details(): Pick<PythonDetails, "calls" | "moreCalls"> {
		if (this.#calls.length === 0) return {};
		return this.#more === 0 ? { calls: this.#calls } : { calls: this.#calls, moreCalls: this.#more };
	}
}

const PREVIEW_CHARS = 200;

function preview(args: JsonObject): JsonObject {
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => [
			key,
			typeof value === "string" && value.length > PREVIEW_CHARS ? `${value.slice(0, PREVIEW_CHARS)}…` : value,
		]),
	);
}

/**
 * Raise the refusal of nested call `name` in the cell, recorded as a failed call that never ran: plan mode's, before
 * any write, then Loki's.
 */
export async function checkWrites(
	name: string,
	args: JsonObject,
	loki: LokiCell,
	plan: PlanGuard,
	calls: CallLog,
): Promise<void> {
	const verdict = plan.check(name, args);
	if (verdict.kind === "refused") {
		calls.add(name, args, { isError: true });
		throw new Error(verdict.message);
	}
	const lokiVerdict = await loki.check(name, args);
	if (lokiVerdict.kind === "run") return;
	calls.add(name, args, { isError: true });
	throw new Error(lokiVerdict.message);
}
