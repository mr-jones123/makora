// The `update` command line: self-update with no options, model catalog refresh with --models.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCli } from "../src/cli-args.ts";

describe("parsing makora update", () => {
	it("parses the self-update with no options", () => {
		assert.deepEqual(parseCli(["update"], undefined), { kind: "update" });
	});

	it("parses the model catalog refresh with --models", () => {
		assert.deepEqual(parseCli(["update", "--models"], undefined), { kind: "updateModels" });
	});

	it("refuses other update options", () => {
		assert.equal(parseCli(["update", "--x"], undefined).kind, "error");
		assert.equal(parseCli(["update", "extra"], undefined).kind, "error");
	});
});
