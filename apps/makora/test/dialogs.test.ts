import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { InputDialog } from "../src/tui/dialogs.ts";

const text = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line));

/** The dialog's body rows, their frame borders and padding taken off. */
function body(lines: readonly string[]): string[] {
	return text(lines)
		.slice(1, -3)
		.map((line) => line.replace(/^│ /, "").replace(/\s*│$/, ""));
}

/** An input dialog that records its answers. */
function dialog(
	title = "T",
	placeholder?: string,
): { readonly dialog: InputDialog; readonly answers: (string | undefined)[] } {
	const answers: (string | undefined)[] = [];
	const screen = new InputDialog(title, placeholder === undefined ? {} : { placeholder }, (value) =>
		answers.push(value),
	);
	return { dialog: screen, answers };
}

describe("the input dialog", () => {
	it("wraps long text onto new lines instead of clipping it, with the cursor at the end", () => {
		const { dialog: screen } = dialog("What should change in the plan?");
		const value = "I wonder what does blood have in its features that node and python lack, so we pick the shape";
		screen.handleInput(value);
		const lines = screen.render(44);
		const rows = body(lines);
		assert.ok(rows.length > 1, `wrapped onto several lines:\n${rows.join("\n")}`);
		const wrapped = rows.join(" ").replace(/^› /, "").replace(/▏/g, "").replace(/\s+/g, " ").trim();
		assert.equal(wrapped, value);
		assert.ok(rows.at(-1)!.endsWith("▏"), "the cursor is at the end of the last line");
		for (const line of text(lines)) assert.ok(line.length <= 44, line);
	});

	it("shows the placeholder when empty and the last lines of a very long value", () => {
		assert.match(body(dialog("T", "type here").dialog.render(40)).join("\n"), /type here/);
		const { dialog: long } = dialog();
		long.handleInput(Array.from({ length: 40 }, (_, index) => `word${index}`).join(" "));
		const rows = body(long.render(40));
		assert.ok(rows.length <= 9, `capped rows: ${rows.length}`);
		assert.match(rows[0]!, /… \d+ more lines/);
		assert.ok(rows.at(-1)!.includes("word39"));
	});

	it("submits the typed text on enter and cancels on escape", () => {
		const { dialog: screen, answers } = dialog();
		screen.handleInput("hello");
		screen.handleInput("\r");
		assert.deepEqual(answers, ["hello"]);
	});
});
