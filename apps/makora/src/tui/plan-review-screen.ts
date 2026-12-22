// The plan review screen's behaviour: when it opens, what an answer sends, and its layout around the plan view. The
// TUI owns which screen is shown; this file decides what the review screen does on it.
import { readFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Component, VStack } from "@earendil-works/pi-tui";
import { type PlanAnswer, planSlices, planTitle } from "../repl/plan-review.ts";
import { Line, rule } from "./bars.ts";
import type { Dialogs } from "./dialogs.ts";
import { PlanReviewView } from "./plan-review-view.ts";
import type { SessionFeed } from "./session-feed.ts";

/** What the screen needs from the TUI. */
export interface PlanReviewHost {
	readonly dialogs: Dialogs;
	/** The shown conversation's feed; undefined before a session is open. */
	shown(): SessionFeed | undefined;
	/** The terminal's rows. */
	rows(): number;
	info(message: string): void;
	notice(message: string): void;
	/** Put the review screen on display. */
	show(): void;
	/** Leave the review screen for the main screen. */
	close(): void;
	/** An answer is in: follow the transcript and re-read the bars. */
	answered(): void;
}

/** The review screen: the plan view between its title and hint rows, and the answers it sends. */
export class PlanReviewScreen {
	/** The screen's layout: title, rule, the plan, rule, hint row. */
	readonly root: Component;
	/** The component that takes the keys while the screen is shown. */
	readonly view: PlanReviewView;
	readonly #host: PlanReviewHost;
	/** The `at` of the last review the screen opened for on its own; each hand-over opens it once. */
	#offeredAt: number | undefined;

	constructor(host: PlanReviewHost) {
		this.#host = host;
		// The title row, two rules and the hint row take four rows.
		this.view = new PlanReviewView(() => Math.max(1, host.rows() - 4), {
			approve: () => void this.#answer("approve"),
			revise: () => void this.#answer("revise"),
			close: () => host.close(),
		});
		this.root = new VStack([
			new Line((width) => this.view.title(width)),
			rule(),
			{ component: this.view, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			rule(),
			new Line(() => this.view.hint()),
		]);
	}

	/** Open the screen on the plan the shown conversation's model handed over, if one waits for an answer. */
	async open(): Promise<void> {
		const review = this.#host.shown()?.state.planReview;
		if (review?.kind !== "pending") return this.#host.info("No plan waits for review.");
		let markdown: string;
		try {
			markdown = await readFile(review.path, "utf8");
		} catch (error) {
			return this.#host.notice(`Could not read the plan: ${describeError(error)}`);
		}
		this.view.open(review.path, markdown);
		this.#host.show();
	}

	/**
	 * Open the screen once for each plan the model hands over, when `free` (the user is on the main screen with no
	 * dialog open); closed, it stays closed until `/plan review` or the next `plan_ready`.
	 */
	offer(free: boolean): void {
		const review = this.#host.shown()?.state.planReview;
		if (!free || review?.kind !== "pending" || review.at === this.#offeredAt) return;
		this.#offeredAt = review.at;
		void this.open();
	}

	/**
	 * Answer the pending review: approve it with the todo items of its slices, or keep planning with what the user types
	 * (Esc in that field stays on the screen). The screen closes once the answer is chosen.
	 */
	async #answer(kind: PlanAnswer["kind"]): Promise<void> {
		const feed = this.#host.shown();
		const review = feed?.state.planReview;
		if (feed === undefined || review?.kind !== "pending") return this.#host.close();
		const { path, at } = review;
		let answer: PlanAnswer;
		if (kind === "approve") {
			const title = planTitle(this.view.markdown);
			answer = {
				kind,
				path,
				at,
				slices: planSlices(this.view.markdown),
				...(title === undefined ? {} : { title }),
			};
		} else {
			const feedback = (await this.#host.dialogs.input("What should change in the plan?"))?.trim();
			if (feedback === undefined || feedback === "") return;
			answer = { kind, path, at, feedback };
		}
		this.#host.close();
		try {
			await feed.session.answerPlan(feed.conversation, answer, BACKGROUND_CONTEXT);
		} catch (error) {
			return this.#host.notice(`Could not answer the plan review: ${describeError(error)}`);
		}
		this.#host.answered();
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
