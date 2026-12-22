// The `/keybindings` panel: every key makora reads, by the screen that reads it, as the user's overrides left them.
import { type Component, getKeybindings, type Keybinding, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { hintLine } from "./bars.ts";
import { framed } from "./dialogs.ts";
import { keyName } from "./keybindings.ts";
import { theme } from "./theme.ts";

/** One titled group of bindings. */
export interface KeybindingSection {
	readonly title: string;
	readonly ids: readonly Keybinding[];
}

/** The panel's sections, in the order it lists them. */
export const KEYBINDING_SECTIONS: readonly KeybindingSection[] = [
	{
		title: "Main",
		ids: [
			"app.interrupt",
			"app.back",
			"app.cancel",
			"app.exit",
			"app.message.followUp",
			"app.tools.expand",
			"app.agents",
			"app.diff",
			"app.model.select",
			"app.plan",
			"app.todos",
			"app.clipboard.pasteImage",
			"tui.altScreen.pageUp",
			"tui.altScreen.pageDown",
			"tui.altScreen.top",
			"tui.altScreen.bottom",
			"tui.altScreen.search",
		],
	},
	{
		title: "Editor",
		ids: [
			"tui.input.submit",
			"tui.input.newLine",
			"tui.input.tab",
			"tui.editor.cursorWordLeft",
			"tui.editor.cursorWordRight",
			"tui.editor.cursorLineStart",
			"tui.editor.cursorLineEnd",
			"tui.editor.deleteWordBackward",
			"tui.editor.deleteWordForward",
			"tui.editor.deleteToLineStart",
			"tui.editor.deleteToLineEnd",
			"tui.editor.yank",
			"tui.editor.yankPop",
			"tui.editor.undo",
		],
	},
	{ title: "Agents", ids: ["app.agents.diff", "app.agents.merge", "app.agents.stop", "app.agents.remove"] },
	{
		title: "Diff",
		ids: [
			"app.diff.up",
			"app.diff.down",
			"app.diff.focusDiff",
			"app.diff.focusList",
			"app.diff.nextHunk",
			"app.diff.previousHunk",
			"app.diff.nextTab",
			"app.diff.previousTab",
			"app.diff.stage",
			"app.diff.unstage",
			"app.diff.revert",
			"app.diff.split",
			"app.diff.fullscreen",
			"app.diff.ask",
			"app.diff.close",
		],
	},
	{ title: "Plan pane", ids: ["app.plan.up", "app.plan.down", "app.plan.ask", "app.plan.close"] },
	{ title: "Plan review", ids: ["app.planReview.approve", "app.planReview.revise", "app.planReview.close"] },
	{
		title: "Pstack",
		ids: [
			"app.pstack.budget",
			"app.pstack.reset",
			"app.pstack.previousSeat",
			"app.pstack.nextSeat",
			"app.pstack.addSeat",
			"app.pstack.removeSeat",
		],
	},
	{ title: "Aside", ids: ["app.aside.send", "app.aside.pageUp", "app.aside.pageDown"] },
];

/** The share of the terminal's rows the panel's overlay may take. */
export const PANEL_HEIGHT_PERCENT = 80;

/** The frame's top and bottom borders, the blank row and the hint row. */
const FRAME_ROWS = 4;
/** Where a binding's description starts: past `alt+right, ctrl+right, alt+f`, the longest default. */
const KEY_COLUMN = 30;

/** A scrollable list of `KEYBINDING_SECTIONS`; Esc calls `finish`. */
export class KeybindingsPanel implements Component {
	readonly capturesViewportInput = true;
	readonly #rows: () => number;
	readonly #finish: (value: undefined) => void;
	#top = 0;

	constructor(rows: () => number, finish: (value: undefined) => void) {
		this.#rows = rows;
		this.#finish = finish;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const keys = getKeybindings();
		const page = Math.max(1, this.#height() - 1);
		if (keys.matches(data, "tui.select.cancel")) this.#finish(undefined);
		else if (keys.matches(data, "tui.select.up")) this.#top -= 1;
		else if (keys.matches(data, "tui.select.down")) this.#top += 1;
		else if (keys.matches(data, "tui.select.pageUp")) this.#top -= page;
		else if (keys.matches(data, "tui.select.pageDown")) this.#top += page;
	}

	render(width: number): string[] {
		const lines = keybindingLines(Math.max(1, width - 4));
		const height = this.#height();
		this.#top = Math.max(0, Math.min(this.#top, lines.length - height));
		const keys = getKeybindings();
		const scroll = lines.length > height ? `${this.#top + 1}-${this.#top + height} of ${lines.length}` : "";
		const hint = hintLine([
			[keys.getKeys("tui.select.up").slice(0, 1), "scroll"],
			[keys.getKeys("tui.select.cancel").slice(0, 1), "close"],
		]);
		return framed("Key bindings", lines.slice(this.#top, this.#top + height), hint, width, scroll);
	}

	#height(): number {
		return Math.max(1, Math.floor((this.#rows() * PANEL_HEIGHT_PERCENT) / 100) - FRAME_ROWS);
	}
}

/** The panel's body: each section's title, then one `<keys>  <description>` row per binding, a blank row between. */
export function keybindingLines(width: number): string[] {
	const keys = getKeybindings();
	return KEYBINDING_SECTIONS.flatMap((section, index) => [
		...(index === 0 ? [] : [""]),
		theme.bold(theme.accent(section.title)),
		...section.ids.map((id) => {
			const bound = keys.getKeys(id).map(keyName).join(", ");
			const shown = bound === "" ? theme.dim("unbound") : theme.text(bound);
			const pad = " ".repeat(Math.max(1, KEY_COLUMN - visibleWidth(bound === "" ? "unbound" : bound)));
			const description = keys.getDefinition(id).description ?? id;
			return truncateToWidth(`  ${shown}${pad}${theme.muted(description.toLowerCase())}`, width, "…");
		}),
	]);
}
