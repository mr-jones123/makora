import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { installKeybindings } from "../src/tui/keybindings.ts";
import { PlanReviewView } from "../src/tui/plan-review-view.ts";

const PLAN = ["# Plan", "", ...Array.from({ length: 20 }, (_, index) => `- step ${index + 1}`)].join("\n");

/** A view `height` body rows tall over `PLAN`, recording the answers its keys give. */
function view(height = 3): { readonly screen: PlanReviewView; readonly answers: string[] } {
	installKeybindings(join(mkdtempSync(join(tmpdir(), "makora-keys-")), "keybindings.json"));
	const answers: string[] = [];
	const screen = new PlanReviewView(() => height, {
		approve: () => answers.push("approve"),
		revise: () => answers.push("revise"),
		close: () => answers.push("close"),
	});
	screen.open("/home/plans/s1/2026-07-14-plan.md", PLAN);
	return { screen, answers };
}

const text = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

describe("the plan review screen", () => {
	it("draws the plan from its top in a window of the screen's height, and scrolls within it", () => {
		const { screen } = view();
		assert.deepEqual(text(screen.render(40)), ["Plan", "", "- step 1"]);
		screen.handleInput("\x1b[B");
		assert.deepEqual(text(screen.render(40)), ["", "- step 1", "- step 2"]);
		// Paging past the end stops at the last full window.
		for (let page = 0; page < 20; page++) screen.handleInput("\x1b[6~");
		assert.deepEqual(text(screen.render(40)), ["- step 18", "- step 19", "- step 20"]);
	});

	it("renders the plan's markdown: bold, a table and a code fence are not shown raw", () => {
		const { screen } = view(20);
		screen.open(
			"/home/plans/s1/plan.md",
			[
				"# Plan",
				"",
				"**Important.** and `code`.",
				"",
				"| Tool | Does |",
				"|---|---|",
				"| read | x |",
				"",
				"```python",
				"x = 1",
				"```",
			].join("\n"),
		);
		const out = text(screen.render(70)).join("\n");
		assert.doesNotMatch(out, /\*\*Important/);
		assert.doesNotMatch(out, /\|---\|/);
		assert.match(out, /Important\./);
		assert.match(out, /read/);
		assert.match(out, /x = 1/);
	});

	it("titles the screen with the plan's file and names the three answers in its hint row", () => {
		const { screen } = view();
		assert.match(stripTerminalSequences(screen.title(80)), /^Plan ready: 2026-07-14-plan\.md/);
		assert.equal(
			stripTerminalSequences(screen.hint()),
			"↑↓ scroll · enter approve and implement · r keep planning · esc close",
		);
	});

	it("answers approve on enter, keep planning on r and close on esc", () => {
		const { screen, answers } = view();
		for (const key of ["\r", "r", "\x1b"]) screen.handleInput(key);
		assert.deepEqual(answers, ["approve", "revise", "close"]);
	});
});
