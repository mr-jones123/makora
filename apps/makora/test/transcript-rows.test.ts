import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationId, EntryId, EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import { JOB_RESULT_ENTRY } from "../src/repl/jobs.ts";
import { toolCellOf, transcriptRows } from "../src/transcript-rows.ts";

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

describe("a job result entry", () => {
	const entry = (data: JsonObject): EntryRecord => ({
		id: 7 as EntryId,
		conversationId: 1 as ConversationId,
		kind: JOB_RESULT_ENTRY,
		data,
	});

	it("becomes a job row with its exit code and output", () => {
		const data = { id: "job-1", status: "done", command: "ls", text: "", exitCode: 0, output: "a\nb" };
		assert.deepEqual(transcriptRows([entry(data)], undefined), [
			{ kind: "job", key: "7", id: "job-1", status: "done", command: "ls", exitCode: 0, output: "a\nb" },
		]);
	});

	it("takes the output from the text of an entry written before entries carried it", () => {
		const text = '<job_result id="job-1" status="done" exit="0">\n$ echo a\necho b\na\nb\n</job_result>';
		const data = { id: "job-1", status: "done", command: "echo a\necho b", text };
		assert.deepEqual(transcriptRows([entry(data)], undefined), [
			{ kind: "job", key: "7", id: "job-1", status: "done", command: "echo a\necho b", output: "a\nb" },
		]);
	});
});
