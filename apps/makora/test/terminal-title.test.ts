import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { terminalTitle } from "../src/tui/bars.ts";

describe("the terminal window title", () => {
	it("names the session and the folder it runs in", () => {
		assert.equal(
			terminalTitle("Kernel Snapshot Audit", "/Users/xy/Programming/Self-Projects/makora"),
			"makora - Kernel Snapshot Audit - makora",
		);
	});

	it("names the folder alone while the session has no title", () => {
		assert.equal(terminalTitle(undefined, "/Users/xy/Programming/em/capri"), "makora - capri");
	});
});
