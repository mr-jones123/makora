// The aside thread and `/send`: a temporary read-only thread beside the main conversation, whose last answer Ctrl+T
// queues to main, and sending queued prompts into a running turn now.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { lastAnswer, type SessionFeed } from "./session-feed.ts";

/** What the aside needs of the TUI. */
export interface AsideHost {
	feed(): SessionFeed;
	/** The feed of conversation `id` if the TUI keeps one; the aside's is forgotten when it is discarded. */
	takeFeed(id: ConversationId): SessionFeed | undefined;
	activate(id: ConversationId): Promise<void>;
	info(message: string): void;
	notice(message: string): void;
}

/** The session's temporary aside thread: at most one, discarded once left or sent. */
export class Aside {
	readonly #host: AsideHost;
	#id: ConversationId | undefined;
	// Its note is on its way to main, so a second Ctrl+T in that moment does not queue it twice.
	#sending = false;

	constructor(host: AsideHost) {
		this.#host = host;
	}

	/** Whether `id` is the aside thread. */
	is(id: ConversationId): boolean {
		return id === this.#id;
	}

	/** Open the aside over the main conversation, or show the one already open. */
	async open(): Promise<void> {
		const open = this.#id;
		if (open !== undefined) return this.#host.activate(open);
		const aside = await this.#host.feed().session.openAside(BACKGROUND_CONTEXT);
		this.#id = aside.id;
		await this.#host.activate(aside.id);
	}

	/** Ctrl+T in the aside: queue its last answer as a follow-up of the main conversation, then discard it. */
	send(feed: SessionFeed | undefined, report: (error: unknown) => void): boolean {
		if (feed === undefined || !this.is(feed.conversation.id) || this.#sending) return false;
		this.#sending = true;
		void this.#send(feed)
			.catch(report)
			.finally(() => {
				this.#sending = false;
			});
		return true;
	}

	async #send(feed: SessionFeed): Promise<void> {
		const note = lastAnswer(feed.state.rows);
		if (note === undefined) return this.#host.notice("The aside has no answer to send yet.");
		await feed.session.submit(feed.session.root, note, BACKGROUND_CONTEXT, "followUp");
		await this.#host.activate(feed.session.root.id);
		await this.discard();
		this.#host.info(`Queued as a follow-up: ${noteLine(note)}`);
	}

	/** Forget the aside: its feed stops and the conversation is left behind, since nothing else refers to it. */
	async discard(): Promise<void> {
		const id = this.#id;
		if (id === undefined) return;
		this.#id = undefined;
		const feed = this.#host.takeFeed(id);
		if (feed === undefined) return;
		await feed.stop();
		// A discarded thread still generating would spend tokens on an answer nothing shows.
		feed.conversation.abort(BACKGROUND_CONTEXT).catch(() => {});
	}

	/** The session closed: no aside is open any more. */
	reset(): void {
		this.#id = undefined;
		this.#sending = false;
	}
}

const NOTE_LINE = 80;

/** The note's first non-empty line as it was written, cut to one short line. */
export function noteLine(note: string): string {
	const line = (note.split("\n").find((each) => each.trim() !== "") ?? "").trim();
	return line.length <= NOTE_LINE ? line : `${line.slice(0, NOTE_LINE - 1)}…`;
}

/** Send the active conversation's queued prompts into its running turn now, the first one or all. */
export async function sendQueued(host: AsideHost, all: boolean): Promise<void> {
	const feed = host.feed();
	const queued = feed.state.rows.flatMap((row) => (row.kind === "queued" ? [row] : []));
	const sending = all ? queued : queued.slice(0, 1);
	if (sending.length === 0) return host.notice("No queued prompt to send.");
	let sent = 0;
	let placed = 0;
	for (const row of sending) {
		const outcome = await feed.session.sendQueued(feed.conversation, row.id, row.content, BACKGROUND_CONTEXT);
		if (outcome === "sent") sent++;
		else if (outcome === "placed") placed++;
	}
	const counts = [
		...(sent === 0 ? [] : [`sent ${sent}, read when the model's current step ends`]),
		...(placed === 0 ? [] : [`already in the turn: ${placed}`]),
	];
	host.info(counts.length === 0 ? "Nothing left to send." : `Queued prompts: ${counts.join(", ")}.`);
}
