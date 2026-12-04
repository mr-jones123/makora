import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slashCommands } from "../src/tui/commands.ts";

describe("the slash menu", () => {
	it("lists makora's commands and no skills: the model picks skills by need", () => {
		const names = slashCommands().map((command) => command.name);
		assert.ok(names.includes("pstack"));
		assert.ok(names.includes("quit"));
		assert.deepEqual(
			names.filter((name) => name.startsWith("skill:")),
			[],
		);
	});
});
