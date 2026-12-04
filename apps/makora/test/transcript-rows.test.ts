import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { toolCellOf } from "../src/transcript-rows.ts";

const call = { id: "call-1", name: "python", arguments: { code: "..." } };

describe("a running cell's bash() calls", () => {
	it("show as nested calls in their places, running and then done, from the cell's running details", () => {
		const running: JsonObject = { args: { command: "npm test" }, position: 1, startedAt: 2_000 };
		const done: JsonObject = {
			args: { command: "ls" },
			position: 0,
			startedAt: 1_000,
			ended: { isError: false, durationMs: 40 },
		};
		const details: JsonObject = {
			kernel: { cell: 3, python: "3.12", dill: "0.4", cwd: "/repo" },
			liveBash: [running, done],
		};
		const cell = toolCellOf(call, 500, undefined, { callId: "call-1", name: "python", status: "running", details });
		assert.equal(cell.cell, 3);
		assert.deepEqual(cell.nested, [
			{ name: "bash", args: { command: "ls" }, status: { kind: "done", isError: false, durationMs: 40 } },
			{ name: "bash", args: { command: "npm test" }, status: { kind: "running", startedAt: 2_000 } },
		]);
	});

	it("are not shown twice once the cell has its result, whose calls list them", () => {
		const cell = toolCellOf(call, 500, undefined, { callId: "call-1", name: "python", status: "running" });
		assert.equal(cell.nested, undefined);
	});
});
