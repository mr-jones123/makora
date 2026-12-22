// The floating pane over the main screen that shows the aside thread: its transcript, newest lines first in view and
// scrolled back by page keys, and its own editor, whose text goes to the aside.
import { type Component, type Focusable, getKeybindings, type OverlayOptions, type TUI } from "@earendil-works/pi-tui";
import { hintLine } from "./bars.ts";
import { framed } from "./dialogs.ts";
import { pressedBindings } from "./keybindings.ts";
import { RoundedEditor } from "./rounded-editor.ts";
import type { SessionFeed } from "./session-feed.ts";
import { editorTheme, theme } from "./theme.ts";
import { TranscriptView } from "./transcript-view.ts";

/** The share of the terminal's rows the pane may take. */
const ASIDE_PANE_HEIGHT_PERCENT = 80;

/** Where the pane sits: centered over the main screen, wide enough to read, never taller than its share of rows. */
export const ASIDE_PANE_LAYOUT: OverlayOptions = {
	anchor: "center",
	width: "80%",
	minWidth: 40,
	maxHeight: `${ASIDE_PANE_HEIGHT_PERCENT}%`,
};

/** The frame's top and bottom borders, the blank row and the hint row. */
const FRAME_ROWS = 4;
/** Animation step of running markers in the transcript, as in the main screen. */
const FRAME_MS = 125;

/** What the pane asks of its owner. */
export interface AsidePaneActions {
	/** The user entered `text` in the pane's editor. */
	submit(text: string): void;
	/** Queue the aside's last answer to the main conversation. */
	send(): void;
	/** Close the pane and discard the aside. */
	close(): void;
}

/** The aside's overlay: draws within the share of the terminal's rows it is given and handles its own keys. */
export class AsidePane implements Component, Focusable {
	readonly capturesViewportInput = true;
	readonly #tui: TUI;
	readonly #actions: AsidePaneActions;
	readonly #editor: RoundedEditor;
	readonly #transcript: TranscriptView;
	/** Lines the window is scrolled back from the newest; 0 follows the end. */
	#back = 0;
	/** Lines of the transcript window at the last render, which a page key moves by. */
	#window = 1;
	#note: string | undefined;

	constructor(feed: SessionFeed, tui: TUI, actions: AsidePaneActions) {
		this.#tui = tui;
		this.#actions = actions;
		this.#transcript = new TranscriptView(() => ({
			rows: feed.state.rows,
			hasEarlier: false,
			expanded: false,
			frame: Math.floor(Date.now() / FRAME_MS),
		}));
		this.#editor = new RoundedEditor(tui, editorTheme, { paddingX: 1 });
		this.#editor.onSubmit = (text) => {
			if (text.trim() === "") return;
			this.#editor.addToHistory(text);
			this.#back = 0;
			actions.submit(text);
		};
	}

	get focused(): boolean {
		return this.#editor.focused;
	}

	set focused(value: boolean) {
		this.#editor.focused = value;
	}

	/** Show `text` in the hint row until the next key. */
	note(text: string): void {
		this.#note = text;
		this.#tui.requestRender();
	}

	invalidate(): void {
		this.#transcript.invalidate();
		this.#editor.invalidate();
	}

	handleInput(data: string): void {
		this.#note = undefined;
		const [pressed] = pressedBindings(data, ["app.back", "app.aside.send", "app.aside.pageUp", "app.aside.pageDown"]);
		const page = Math.max(1, this.#window - 1);
		switch (pressed) {
			case "app.back":
				this.#actions.close();
				return;
			case "app.aside.send":
				this.#actions.send();
				return;
			case "app.aside.pageUp":
				this.#back += page;
				break;
			case "app.aside.pageDown":
				this.#back = Math.max(0, this.#back - page);
				break;
			case undefined:
				this.#editor.handleInput(data);
				break;
		}
		this.#tui.requestRender();
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const editor = this.#editor.render(inner);
		const lines = this.#transcript.render(inner);
		const room =
			Math.floor((this.#tui.terminal.rows * ASIDE_PANE_HEIGHT_PERCENT) / 100) - FRAME_ROWS - editor.length - 1;
		this.#window = Math.max(1, Math.min(lines.length, room));
		this.#back = Math.max(0, Math.min(this.#back, lines.length - this.#window));
		const end = lines.length - this.#back;
		const shown =
			lines.length === 0 ? [theme.dim("Ask the aside a question below.")] : lines.slice(end - this.#window, end);
		const scrolled = this.#back === 0 ? "" : `${this.#back} lines below`;
		return framed("aside · read only", [...shown, "", ...editor], this.#note ?? this.#hint(), width, scrolled);
	}

	#hint(): string {
		const keys = getKeybindings();
		return hintLine([
			[keys.getKeys("app.aside.send").slice(0, 1), "send to main"],
			[keys.getKeys("app.back").slice(0, 1), "close"],
			[keys.getKeys("app.aside.pageUp").slice(0, 1), "older"],
			[keys.getKeys("app.aside.pageDown").slice(0, 1), "newer"],
		]);
	}
}
