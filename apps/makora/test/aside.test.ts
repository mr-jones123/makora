import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noteLine } from "../src/tui/aside.ts";

describe("the notice for a note the aside sent", () => {
	it("keeps the note's first line as written, backticks included", () => {
		assert.equal(noteLine("\n`app.py` prints `hello`.\nmore"), "`app.py` prints `hello`.");
	});

	it("cuts a long line to one short line", () => {
		const line = noteLine("x".repeat(200));
		assert.equal(line.length, 80);
		assert.ok(line.endsWith("…"));
	});
});
