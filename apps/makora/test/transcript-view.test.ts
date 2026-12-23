import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { JobRow } from "../src/transcript-rows.ts";
import type { FeedRow } from "../src/tui/session-feed.ts";
import { jobColor, theme } from "../src/tui/theme.ts";
import { TranscriptView } from "../src/tui/transcript-view.ts";

const render = (rows: readonly FeedRow[], width = 40, expanded = false) =>
	new TranscriptView(() => ({ rows, hasEarlier: false, expanded, frame: 0 })).render(width);
const plain = (rows: readonly FeedRow[], width = 40, expanded = false) =>
	render(rows, width, expanded).map((line) => stripTerminalSequences(line));

describe("a user message", () => {
	it("sits on the prompt background across the full width, each wrapped line included", () => {
		const lines = render([{ kind: "user", key: "u", text: "word ".repeat(12).trim(), images: [] }], 30);
		assert.ok(lines.length > 1);
		for (const line of lines) {
			assert.ok(line.startsWith("\x1b[48;2;41;46;66m"));
			assert.equal(stripTerminalSequences(line).length, 30);
		}
		assert.ok(stripTerminalSequences(lines[0] ?? "").startsWith(" › word"));
	});
});

describe("a collapsed thinking row", () => {
	it("wraps the whole thought with whitespace collapsed, at most three lines, the last cut with an ellipsis", () => {
		const text =
			"one two three four five six seven eight nine ten\n\n eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty";
		const lines = plain([{ kind: "thinking", key: "t", text }], 30);
		assert.equal(lines.length, 3);
		assert.ok(lines[0]?.startsWith("∴ thinking · one two"));
		assert.ok(lines[2]?.endsWith("…"));
		assert.ok(!lines.join(" ").includes("  "));
	});

	it("takes fewer lines when the thought is short", () => {
		assert.deepEqual(plain([{ kind: "thinking", key: "t", text: "short" }]), ["∴ thinking · short"]);
	});

	it("wraps only the prefix it shows, so a wall of long thoughts renders at once", () => {
		const words = "alpha bravo charlie delta echo foxtrot".split(" ");
		const rows: FeedRow[] = Array.from({ length: 1200 }, (_, index) => ({
			kind: "thinking",
			key: `t${index}`,
			text: Array.from({ length: 1200 }, (_, k) => words[(index + k) % words.length]).join(" "),
		}));
		const started = Date.now();
		const lines = render(rows, 100);
		const ms = Date.now() - started;
		assert.equal(lines.length, 1200 * 3 + 1199);
		assert.ok(ms < 500, `rendering 1200 long thinking rows took ${ms} ms`);
	});
});

describe("tool rows", () => {
	it("color a python cell's name in the python color and a bash call's in the shell color", () => {
		const python = render([
			{
				kind: "tool",
				key: "p",
				cell: { callId: "p", name: "python", args: { code: "x = 1" }, cell: 2, status: { kind: "pending" } },
			},
		])[0];
		const bash = render([
			{
				kind: "tool",
				key: "b",
				cell: { callId: "b", name: "bash", args: { command: "ls" }, status: { kind: "pending" } },
			},
		])[0];
		assert.ok(python?.includes(theme.python("python · cell 2")));
		assert.ok(bash?.includes(theme.shell("bash")));
	});
});

describe("a job row", () => {
	const row: JobRow = {
		kind: "job",
		key: "j",
		id: "job-4f1247c2",
		status: "done",
		command: "npm test",
		exitCode: 0,
		output: "ok 1\nok 2",
	};

	it("is one line by default", () => {
		assert.deepEqual(plain([row]), ["↩ job job-4f1247c2 · done · exit 0"]);
	});

	it("shows its command and output when expanded", () => {
		assert.deepEqual(plain([row], 40, true), [
			"↩ job job-4f1247c2 · done · exit 0",
			"  $ npm test",
			"  ok 1",
			"  ok 2",
		]);
	});

	it("colors a non-zero exit as an error", () => {
		assert.ok(render([{ ...row, exitCode: 143 }])[0]?.includes(theme.error("done · exit 143")));
	});

	it("draws its id in the job's own color, the one the jobs panel uses", () => {
		assert.ok(render([row])[0]?.includes(jobColor("job-4f1247c2")("↩ job job-4f1247c2")));
	});

	it("says it is queued while it waits in the inbox", () => {
		assert.deepEqual(plain([{ ...row, queued: true }], 60), ["↩ job job-4f1247c2 · done · exit 0 (queued)"]);
	});
});

describe("job colors", () => {
	it("give one job the same color every time and spread many jobs over several colors", () => {
		assert.equal(jobColor("job-1dc14a8b")("x"), jobColor("job-1dc14a8b")("x"));
		const ids = ["job-1dc14a8b", "job-2b50f0ae", "job-95bb35ff", "job-529c33d9", "job-24e374a9", "job-4f1247c2"];
		assert.ok(new Set(ids.map((id) => jobColor(id)("x"))).size >= 3);
	});
});

describe("an assistant row", () => {
	it("draws a closed mermaid block as box art, not its source", () => {
		const text = "Flow:\n\n```mermaid\nflowchart LR\nA --> B\n```";
		const lines = plain([{ kind: "assistant", key: "a", text, streaming: false }], 60).join("\n");
		assert.ok(!lines.includes("flowchart"), lines);
		assert.match(lines, /[┌│─]/);
	});
});
