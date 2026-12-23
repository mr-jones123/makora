// The aside pane and `/send`: a floating, read-only thread over the main conversation whose last answer Ctrl+T queues
// to main, and sending queued prompts into a running turn now.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { ASIDE_PANE_LAYOUT, AsidePane } from "./aside-pane.ts";
import { lastAnswer, SessionFeed } from "./session-feed.ts";

/** What sending queued prompts needs of the TUI. */
export interface FeedHost {
	/** The main screen's feed. */
	feed(): SessionFeed;
	info(message: string): void;
	notice(message: string): void;
}

/** What the aside needs of the TUI: the screen its pane floats over. */
export interface AsideHost extends FeedHost {
	readonly tui: TUI;
}

/** The aside's state; `open` holds its own feed, which never becomes the main screen's. */
export type AsideState =
	| { readonly kind: "closed" }
	// The aside conversation is being made, so a second `/btw` in that moment does not make another.
	| { readonly kind: "opening" }
	| {
			readonly kind: "open";
			readonly feed: SessionFeed;
			readonly pane: AsidePane;
			readonly handle: OverlayHandle;
			readonly unsubscribe: () => void;
			// Its note is on its way to main, so a second Ctrl+T in that moment does not queue it twice.
			readonly sending: boolean;
	  };

const CLOSED: AsideState = { kind: "closed" };

/** The session's temporary aside: at most one, a pane over the main screen, discarded once closed or sent. */
export class Aside {
	readonly #host: AsideHost;
	#state: AsideState = CLOSED;

	constructor(host: AsideHost) {
		this.#host = host;
	}

	/** The aside's state, for the tests. */
	get state(): AsideState {
		return this.#state;
	}

	/** Open the aside pane over the main screen, or focus the one already open. */
	async open(): Promise<void> {
		const current = this.#state;
		if (current.kind === "open") return current.handle.focus();
		if (current.kind === "opening") return;
		const opening: AsideState = { kind: "opening" };
		this.#state = opening;
		let feed: SessionFeed | undefined;
		try {
			const main = this.#host.feed();
			const conversation = await main.session.openAside(BACKGROUND_CONTEXT);
			const created = new SessionFeed(main.session, conversation);
			feed = created;
			await created.start();
			// The session closed while the aside was made: nothing shows it any more.
			if (this.#state !== opening) return this.#drop(created);
			const { tui } = this.#host;
			const pane = new AsidePane(created, tui, {
				submit: (text) => this.#submit(created, text),
				send: () => this.#send(),
				close: () => void this.discard().catch((error: unknown) => this.#host.notice(describe(error))),
			});
			const unsubscribe = created.onChange(() => tui.requestRender());
			this.#state = {
				kind: "open",
				feed: created,
				pane,
				handle: tui.showOverlay(pane, ASIDE_PANE_LAYOUT),
				unsubscribe,
				sending: false,
			};
		} catch (error) {
			// A feed that started or failed still holds a watcher and the aside conversation: let both go.
			if (feed !== undefined) await this.#drop(feed).catch(() => undefined);
			if (this.#state === opening) this.#state = CLOSED;
			throw error;
		}
	}

	/** Close the pane and forget the aside: its feed stops and the conversation is left behind, since nothing else refers to it. */
	async discard(): Promise<void> {
		const current = this.#state;
		if (current.kind !== "open") return;
		this.#state = CLOSED;
		current.unsubscribe();
		current.handle.hide();
		await this.#drop(current.feed);
	}

	/** The session closed: no aside is open any more. */
	reset(): void {
		const current = this.#state;
		this.#state = CLOSED;
		if (current.kind !== "open") return;
		current.unsubscribe();
		current.handle.hide();
		void this.#drop(current.feed).catch((error: unknown) => this.#host.notice(describe(error)));
	}

	#submit(feed: SessionFeed, text: string): void {
		feed.session.submit(feed.conversation, text, BACKGROUND_CONTEXT, "steer").catch((error: unknown) => {
			feed.addLocal("notice", describe(error));
		});
	}

	/** Ctrl+T in the pane: queue its last answer as a follow-up of the main conversation, then discard the aside. */
	#send(): void {
		const current = this.#state;
		if (current.kind !== "open" || current.sending) return;
		const note = lastAnswer(current.feed.state.rows);
		if (note === undefined) {
			current.pane.note("The aside has no answer to send yet.");
			return;
		}
		this.#state = { ...current, sending: true };
		void (async () => {
			try {
				await current.feed.session.submit(current.feed.session.root, note, BACKGROUND_CONTEXT, "followUp");
				await this.discard();
				this.#host.info(`Queued as a follow-up: ${noteLine(note)}`);
			} catch (error) {
				current.pane.note(describe(error));
				if (this.#state.kind === "open" && this.#state.feed === current.feed)
					this.#state = { ...this.#state, sending: false };
			}
		})();
	}

	async #drop(feed: SessionFeed): Promise<void> {
		await feed.stop();
		// A discarded thread still generating would spend tokens on an answer nothing shows.
		feed.conversation.abort(BACKGROUND_CONTEXT).catch(() => {});
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const NOTE_LINE = 80;

/** The note's first non-empty line as it was written, cut to one short line. */
export function noteLine(note: string): string {
	const line = (note.split("\n").find((each) => each.trim() !== "") ?? "").trim();
	return line.length <= NOTE_LINE ? line : `${line.slice(0, NOTE_LINE - 1)}…`;
}

/** Send the active conversation's queued prompts into its running turn now, the first one or all. */
export async function sendQueued(host: FeedHost, all: boolean): Promise<void> {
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
