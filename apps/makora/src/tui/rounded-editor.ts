// pi-tui's Editor drawn inside a rounded box instead of between two rules, with a hook that sees a terminal paste
// before the editor inserts it.
import {
	Editor,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "./theme.ts";

/** An Editor with side borders and rounded corners; the autocomplete list renders below the box. */
export class RoundedEditor extends Editor {
	#bottom = "";
	/** Colors the box; plan mode sets the warning color, so the box says writes are fenced. */
	borderStyle: (text: string) => string = theme.border;
	/** Takes a terminal paste's text before the editor inserts it; true when it did, and the editor inserts nothing. */
	onPaste?: (text: string) => boolean;

	override handleInput(data: string): void {
		// pi-tui's terminal hands a bracketed paste over whole, in one call (the `paste` event in its `terminal.ts`).
		const whole = this.onPaste !== undefined && data.startsWith(PASTE_START) && data.endsWith(PASTE_END);
		if (whole && this.onPaste?.(data.slice(PASTE_START.length, -PASTE_END.length))) return;
		super.handleInput(data);
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		return this.borderStyle(`╭${stripTerminalSequences(super.renderTopBorder(width, hiddenLineCount))}╮`);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		this.#bottom = this.borderStyle(`╰${stripTerminalSequences(super.renderBottomBorder(width, hiddenLineCount))}╯`);
		return this.#bottom;
	}

	override render(width: number): string[] {
		const lines = super.render(Math.max(1, width - 2));
		const bottom = lines.indexOf(this.#bottom, 1);
		return lines.map((line, index) => {
			if (index === 0 || index === bottom) return line;
			if (index > bottom) return ` ${line}`;
			const pad = " ".repeat(Math.max(0, width - 2 - visibleWidth(line)));
			return `${this.borderStyle("│")}${line}${pad}${this.borderStyle("│")}`;
		});
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return super.handleMouse({ ...event, x: event.x - 1, width: Math.max(1, event.width - 2) });
	}
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
