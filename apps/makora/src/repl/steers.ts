// The user's steers into a running conversation, for the host waits of its cells: a wait on a job or on children ends
// when one arrives, so the message reaches the model at the next tool boundary instead of after the wait.
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type DocumentReader, InboxDoc, type InboxItem } from "@earendil-works/pi-durable";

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
