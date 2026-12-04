import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCli } from "../src/cli-args.ts";
import { benchReport, readBenchPairs, runBench } from "../src/memory/bench.ts";
import type { Labeler, Relation, RelationOdds } from "../src/memory/dreamer.ts";

/** A chat example as the dreamer's training data holds it. */
function example(message: string, relation: Relation): string {
	return JSON.stringify({
		messages: [
			{ role: "system", content: "You keep a coding project's memory." },
			{ role: "user", content: message },
			{ role: "assistant", content: JSON.stringify({ relation, reason: "because" }) },
		],
	});
}

const answer = (relation: string) => JSON.stringify({ relation, reason: "r" });

describe("the dreamer bench", () => {
	it("reads labelled chat examples and reports the lines that are not", () => {
		const text = [
			example("pair 1", "same"),
			"{ not json",
			JSON.stringify({ messages: [] }),
			"",
			example("pair 2", "updates"),
			"null",
		].join("\n");
		assert.deepEqual(readBenchPairs(text), {
			pairs: [
				{ message: "pair 1", gold: "same" },
				{ message: "pair 2", gold: "updates" },
			],
			skipped: [2, 3, 6],
		});
	});

	it("scores the dreamer, says what its odds escalate, and scores the result with the stronger model", async () => {
		const pairs = [
			{ message: "a", gold: "distinct" as const },
			{ message: "b", gold: "updates" as const },
			{ message: "c", gold: "refines" as const },
			{ message: "d", gold: "contradicts" as const },
		];
		// The dreamer misses both changes; its odds flag b, and c, which it got right.
		const said: Record<string, [string, RelationOdds]> = {
			a: ["distinct", { distinct: 0.99 }],
			b: ["distinct", { distinct: 0.8, updates: 0.15 }],
			c: ["refines", { refines: 0.9, updates: 0.05 }],
			d: ["distinct", { distinct: 0.995, contradicts: 0.005 }],
		};
		const dreamer: Labeler = async (message) => ({
			text: answer(said[message]![0]),
			usage: { cost: 0, input: 1, output: 1 },
			odds: said[message]![1],
		});
		const judge: Labeler = async (message) => ({
			text: answer(message === "b" ? "updates" : "same"),
			usage: { cost: 0.02, input: 1, output: 1 },
		});
		const seen: number[] = [];
		const { rows, cost } = await runBench(pairs, dreamer, judge, (done) => seen.push(done));
		assert.deepEqual(seen, [1, 2, 3, 4]);
		assert.equal(cost, 0.04, "two pairs escalated");
		const report = benchReport(rows, { dreamer: "ollama/dreamer", judge: "judge-1" }, cost);
		assert.match(report, /^ollama\/dreamer on 4 pairs: agreement 50\.0%, macro-F1 0\.38\n/);
		assert.match(report, /recall: refines 1\/1, updates 0\/1, contradicts 0\/1, distinct 1\/1\n/);
		assert.match(report, /: 2 pairs \(50\.0%\), holding 1 of 2 real changes\n/);
		assert.match(report, /With judge-1 on the escalated pairs: agreement 50\.0%, macro-F1 0\.42, \$0\.0400 spent/);
		assert.match(report, /recall: refines 0\/1, updates 1\/1, contradicts 0\/1, distinct 1\/1$/);
	});

	it("is a dream subcommand with a file, an optional limit and escalation", () => {
		assert.deepEqual(parseCli(["dream", "bench", "test.jsonl", "--limit", "20", "--escalate"], undefined), {
			kind: "dreamBench",
			file: "test.jsonl",
			escalate: true,
			fake: false,
			limit: 20,
		});
		assert.deepEqual(parseCli(["dream", "bench", "test.jsonl"], undefined), {
			kind: "dreamBench",
			file: "test.jsonl",
			escalate: false,
			fake: false,
		});
		for (const argv of [
			["dream", "bench"],
			["dream", "bench", "a", "b"],
			["dream", "bench", "a", "--limit", "0"],
			["dream", "bench", "a", "--limit"],
		]) {
			assert.equal(parseCli(argv, undefined).kind, "error", argv.join(" "));
		}
	});
});
