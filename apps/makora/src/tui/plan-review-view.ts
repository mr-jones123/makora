// The plan review screen: the plan the model handed over with `plan_ready`, drawn in full and scrollable, with the
// user's answers in its hint row: approve and implement, keep planning, or close and answer later.
import { basename, dirname } from "node:path";
import { type Component, getKeybindings, isKeyRelease, Markdown } from "@earendil-works/pi-tui";
import { tildify } from "../paths.ts";
import { hintLine, spread } from "./bars.ts";
import { MAKORA_KEYBINDINGS, type MakoraKeybinding, pressedBindings } from "./keybindings.ts";
import { mermaidTransform } from "./mermaid.ts";
import { markdownTheme, theme } from "./theme.ts";

/** What the screen's answer keys do. */
export interface PlanReviewActions {
	approve(): void;
	revise(): void;
	close(): void;
}

const ANSWER_KEYS = ["app.planReview.approve", "app.planReview.revise", "app.planReview.close"] as const;

const ACTION_OF: Readonly<Record<(typeof ANSWER_KEYS)[number], keyof PlanReviewActions>> = {
	"app.planReview.approve": "approve",
	"app.planReview.revise": "revise",
	"app.planReview.close": "close",
};

/** The plan's body, a window of `height()` rows; the title and hint rows are the screen's own lines around it. */
export class PlanReviewView implements Component {
	readonly #height: () => number;
	readonly #actions: PlanReviewActions;
	#path = "";
	#markdown = "";
	/** The plan rendered as markdown, the same renderer as the transcript's answers. */
	readonly #doc = new Markdown("", 0, 0, markdownTheme, undefined, { transform: mermaidTransform });
	/** The body line the window starts at, clamped to the content at the next render. */
	#top = 0;

	constructor(height: () => number, actions: PlanReviewActions) {
		this.#height = height;
		this.#actions = actions;
	}

	/** Show the plan `markdown`, read from `path`, from its top. */
	open(path: string, markdown: string): void {
		this.#path = path;
		this.#markdown = markdown;
		this.#doc.setText(markdown);
		this.#top = 0;
	}

	/** The plan as shown, the text an approval reads its slices from. */
	get markdown(): string {
		return this.#markdown;
	}

	invalidate(): void {
		this.#doc.invalidate();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		const keys = getKeybindings();
		const page = Math.max(1, this.#height() - 1);
		if (keys.matches(data, "tui.select.up")) this.#top -= 1;
		else if (keys.matches(data, "tui.select.down")) this.#top += 1;
		else if (keys.matches(data, "tui.select.pageUp")) this.#top -= page;
		else if (keys.matches(data, "tui.select.pageDown")) this.#top += page;
		else {
			const pressed = pressedBindings(data, ANSWER_KEYS)[0];
			if (pressed !== undefined) this.#actions[ACTION_OF[pressed]]();
		}
	}

	/** `Plan ready: <file>` with the plan's folder on the right. */
	title(width: number): string {
		const left = `${theme.bold(theme.warning("Plan ready:"))} ${theme.bold(basename(this.#path))}`;
		return spread(left, theme.muted(tildify(dirname(this.#path))), width);
	}

	/** The hint row: scroll, then the three answers from their bindings. */
	hint(): string {
		const keys = getKeybindings();
		const first = (id: MakoraKeybinding | "tui.select.up" | "tui.select.down") => keys.getKeys(id).slice(0, 1);
		return hintLine([
			[[...first("tui.select.up"), ...first("tui.select.down")], "scroll"],
			...ANSWER_KEYS.map((id) => [first(id), MAKORA_KEYBINDINGS[id].description] as const),
		]);
	}

	render(width: number): string[] {
		const lines = this.#doc.render(width);
		const height = this.#height();
		this.#top = Math.max(0, Math.min(this.#top, lines.length - height));
		return lines.slice(this.#top, this.#top + height);
	}
}
