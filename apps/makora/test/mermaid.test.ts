import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { mermaidTransform } from "../src/tui/mermaid.ts";
import { theme } from "../src/tui/theme.ts";

const fence = (body: string) => `before\n\n\`\`\`mermaid\n${body}\n\`\`\`\n\nafter`;

describe("mermaidTransform", () => {
	it("turns a closed flowchart fence into code-span rows of themed box art", () => {
		const out = mermaidTransform(fence("flowchart LR\nA --> B"), 80);
		assert.ok(!out.includes("flowchart"));
		assert.match(stripTerminalSequences(out), /[┌│─]/);
		assert.ok(out.includes("`"));
		assert.ok(out.includes(theme.border("").slice(0, -5)), "box drawn in the theme's border color");
		assert.ok(out.startsWith("before") && out.trimEnd().endsWith("after"));
	});

	it("leaves a diagram it cannot draw as source", () => {
		const markdown = fence("garbage diagram that is not mermaid");
		assert.equal(mermaidTransform(markdown, 80), markdown);
	});

	it("draws a diagram wider than the width clipped to it, naming its columns", () => {
		const markdown = fence(
			"flowchart LR\nA[a long first label] --> B[a long second label] --> C[a long third label]",
		);
		const out = mermaidTransform(markdown, 30);
		assert.notEqual(out, markdown);
		assert.match(stripTerminalSequences(out), /[┌│─]/);
		assert.match(stripTerminalSequences(out), /columns wide; clipped to 30/);
		assert.ok(!stripTerminalSequences(out).includes("flowchart LR"));
	});

	it("leaves an open fence untouched while it streams", () => {
		const markdown = "before\n\n```mermaid\nflowchart LR\nA --> B";
		assert.equal(mermaidTransform(markdown, 80), markdown);
	});
});
