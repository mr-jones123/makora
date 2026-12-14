import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAKORA_KEYBINDINGS } from "../src/tui/keybindings.ts";
import { planRows } from "../src/tui/plan-doc.ts";
import { renderMermaid } from "../src/tui/plan-mermaid.ts";
import { renderPlanRows } from "../src/tui/plan-pane.ts";
import { INITIAL_PLAN, reducePlan } from "../src/tui/plan-state.ts";

describe("plan pane", () => {
	it("parses headings, steps and fenced mermaid into rows", () => {
		const rows = planRows(
			"# Title\n\nWhy: the lockout\n\n1. do a\n2. do b\n\n```mermaid\nflowchart TD\nA --> B\n```",
		);
		assert.deepEqual(
			rows.map((row) => row.kind),
			["heading", "text", "step", "step", "diagram"],
		);
		assert.equal(rows[0]!.kind === "heading" && rows[0]!.level, 1);
		assert.equal(rows[4]!.kind === "diagram" && rows[4]!.source, "flowchart TD\nA --> B");
	});

	it("renders a flowchart as box art and frames a diagram it cannot draw", () => {
		const drawn = renderMermaid("flowchart TD\nA --> B", 40).join("\n");
		assert.match(drawn, /[A-B]/);
		assert.match(drawn, /[│┌─]/);
		const framed = renderMermaid("garbage diagram that is not mermaid", 20).join("\n");
		assert.match(framed, /┌/);
		assert.match(framed, /garbage diagram/);
	});

	it("wraps text and keeps every row within the width", () => {
		const rows = planRows("- a step whose words run past the pane width");
		const lines = renderPlanRows(rows, 20);
		for (const line of lines) assert.ok(line.length <= 20, line);
		assert.ok(lines.length > 1);
	});

	it("reduces the pane state with clamped scroll and focus", () => {
		assert.equal(reducePlan(INITIAL_PLAN, { type: "toggle" }).open, true);
		assert.equal(reducePlan({ open: true, offset: 3, focused: 1 }, { type: "scroll", delta: -10 }).offset, 0);
		assert.equal(reducePlan(INITIAL_PLAN, { type: "moveFocus", delta: -1 }).focused, 0);
	});

	it("binds ctrl+p to the plan pane", () => {
		assert.deepEqual(MAKORA_KEYBINDINGS["app.plan"], { defaultKeys: "ctrl+p", description: "plan" });
	});
});
