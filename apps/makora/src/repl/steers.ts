// The user's input into a conversation and its steers, for the host waits of its cells: a wait on a job or on children
// ends when a steer arrives, so the message reaches the model at the next tool boundary instead of after the wait.
import type { Context } from "@earendil-works/chord/context";
import { uuidv7 } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type DocumentReader,
	type Harness,
	InboxDoc,
	type InboxItem,
	type Submission,
	type UserInput,
} from "@earendil-works/pi-durable";
import { admitInput, type InputTarget } from "../agents/family.ts";
import { wakeMessageWaiter } from "../agents/wait.ts";
import { type PlanAnswer, recordAnswer } from "./plan-review.ts";

/** One wait's watch of a conversation: `signal` aborts when a user steer arrives; `stop` ends the watch. */
export type SteerWatch = { readonly signal: AbortSignal; stop(): void };

/** The session's watches of user steers, by conversation; `session.submit` reports each steer it admits. */
export class UserSteers {
	readonly #watches = new Map<ConversationId, Set<AbortController>>();

	/** Watch `conversationId` for user steers that arrive from now on, until `stop`. */
	watch(conversationId: ConversationId): SteerWatch {
		const controller = new AbortController();
		let watches = this.#watches.get(conversationId);
		if (watches === undefined) {
			watches = new Set();
			this.#watches.set(conversationId, watches);
		}
		const own = watches;
		own.add(controller);
		return {
			signal: controller.signal,
			stop: () => {
				own.delete(controller);
				if (own.size === 0 && this.#watches.get(conversationId) === own) this.#watches.delete(conversationId);
			},
		};
	}

	/** A user steer for `conversationId` was committed: abort every current watch of it. */
	arrived(conversationId: ConversationId): void {
		const watches = this.#watches.get(conversationId);
		if (watches === undefined) return;
		this.#watches.delete(conversationId);
		for (const controller of watches) controller.abort();
	}
}

/** Whether `item` is a steer the user sent: user input carries no entry, `<job_result>` inputs and agent messages do. */
export function isUserSteer(item: Readonly<InboxItem>): boolean {
	return item.mode === "steer" && item.entry === undefined;
}

/**
 * A watch of `conversationId` for one host wait, aborted already when a user steer waits in its inbox. The watch is
 * registered before the inbox is read, so a steer committed between the two is caught by one or the other.
 */
export async function watchSteers(
	steers: UserSteers,
	reader: DocumentReader,
	conversationId: ConversationId,
	context: Context,
): Promise<SteerWatch> {
	const watch = steers.watch(conversationId);
	const inbox = await reader.snapshot(InboxDoc, conversationId, context).catch((error: unknown) => {
		watch.stop();
		throw error;
	});
	if (inbox?.items.some(isUserSteer) !== true) return watch;
	watch.stop();
	return { signal: AbortSignal.abort(), stop: () => {} };
}

/**
 * Admit the user's `input` into `target` and return its submission; undefined for a finished subagent it wakes. A
 * subagent's input is admitted through its anchor, so the run it starts is watched and recorded. An input queued as a
 * steer ends the conversation's waits: its cells' host waits through `steers`, and its parked `wait_agents`. A plan
 * review `answer` is recorded in the admission's commit.
 */
export async function admitUserInput(
	harness: Harness,
	steers: UserSteers,
	target: InputTarget,
	input: UserInput,
	whenBusy: "steer" | "followUp",
	context: Context,
	answer?: PlanAnswer,
): Promise<Submission | undefined> {
	const conversationId = target.handle.id;
	const admitted = await harness.commit(async (tx) => {
		if (answer !== undefined) await recordAnswer(tx, conversationId, answer);
		const request = { content: input, requestId: `user-input:${uuidv7()}`, from: "user" } as const;
		const id = await admitInput(tx, target, request, whenBusy);
		const items = id === undefined ? [] : (await tx.doc(InboxDoc, conversationId)).items;
		return { id, steer: items.some((item) => item.id === id && isUserSteer(item)) };
	}, context);
	if (admitted.steer) {
		steers.arrived(conversationId);
		// The wake cannot share the admission's commit: an admission and a signal each read the tables before they write,
		// and a commit reads none after its first write. A wait that parks after the admission sees the input in the
		// inbox; a crash before the wake leaves a parked wait to its children.
		await harness.commit((tx) => wakeMessageWaiter(tx, conversationId, target.self, { kind: "steer" }), context);
	}
	if (admitted.id === undefined) return undefined;
	const submission = await harness.submission(admitted.id, context);
	if (submission === undefined) throw new Error("The input was not admitted");
	return submission;
}
