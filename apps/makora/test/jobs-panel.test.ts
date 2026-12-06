import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { JobRecord } from "../src/repl/jobs.ts";
import { SPINNER } from "../src/tool-cell.ts";
import { JobsPanel, lastOutputLine } from "../src/tui/jobs-panel.ts";

const job = (n: number, command = `sleep ${n}`): JobRecord => ({
	id: `job-${String(n).padStart(8, "0")}`,
	conversationId: 1 as ConversationId,
	command,
	cwd: "/repo",
	startedAt: 0,
	state: { kind: "running" },
});

const panel = (jobs: readonly JobRecord[], last = "tick 3", width = 80) =>
	new JobsPanel(() => ({ jobs, lastLine: () => last, now: 192_000, frame: 2 }))
		.render(width)
		.map((line) => stripTerminalSequences(line));

describe("the jobs panel", () => {
	it("draws each running job's id, elapsed time and first command line, then its last output line", () => {
		assert.deepEqual(panel([job(1, "npm test\necho done")]), [
			`${SPINNER[2]} job-00000001 · 3m12s · npm test`,
			"  └ tick 3",
		]);
	});

	it("leaves out the output line while a job has printed nothing", () => {
		assert.deepEqual(panel([job(1)], ""), [`${SPINNER[2]} job-00000001 · 3m12s · sleep 1`]);
	});

	it("keeps every line within the width", () => {
		const lines = panel([job(1, "x".repeat(200))], "y".repeat(200), 40);
		assert.ok(lines.every((line) => visibleWidth(line) <= 40));
		assert.ok(lines[0]?.endsWith("…"));
	});

	it("shows four jobs and counts the rest", () => {
		const lines = panel(
			[1, 2, 3, 4, 5, 6].map((n) => job(n)),
			"",
		);
		assert.equal(lines.length, 5);
		assert.equal(lines[4], "… 2 more");
	});

	it("draws nothing when no job runs", () => {
		assert.deepEqual(panel([]), []);
	});
});

describe("a job's last output line", () => {
	it("is the last line with text, trimmed", () => {
		assert.equal(lastOutputLine("a\n  b  \n\n \n"), "b");
		assert.equal(lastOutputLine(""), "");
	});
});
