import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PREAMBLE } from "../src/extension.ts";

describe("the prompt's preamble", () => {
	it("names the todos helpers and the evidence a done item needs", () => {
		assert.match(PREAMBLE, /await todos\.set\(\[\{"text": \.\.\., "done_when": \.\.\.\}, \.\.\.\]\)/);
		assert.match(PREAMBLE, /await todos\.done\(id, evidence\)` with what shows its `done_when` holds/);
		assert.match(PREAMBLE, /cannot call `spawn`, `send`, `collect`, `memory`, `todos`, `quiz` or `show`/);
	});
});
