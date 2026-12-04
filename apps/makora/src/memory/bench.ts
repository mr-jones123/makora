// The dreamer bench: labelled pairs, in the chat format the dreamer was trained on, run through the configured dreamer
// and, when asked, the stronger model a pair escalates to; reported as agreement, macro-F1, recall per relation, and
// how many real changes escalation catches. It shows what `memory.escalate` buys before a dream spends on it.
import { ESCALATE_AT, type Labeler, parseLabel, type Relation, shouldEscalate } from "./dreamer.ts";

/** One labelled pair: the message the dreamer is shown, and the relation it should answer. */
export type BenchPair = { readonly message: string; readonly gold: Relation };

/** How one pair went: the dreamer's label, whether its odds escalated it, and the label that stands. */
export type BenchRow = {
	readonly gold: Relation;
	readonly dreamer: Relation | "unparsed";
	readonly escalated: boolean;
	readonly final: Relation | "unparsed";
};

const RELATIONS: readonly Relation[] = ["same", "refines", "updates", "contradicts", "distinct"];

/**
 * The pairs in a JSONL file of chat examples: a `user` message and an `assistant` reply whose JSON names the relation.
 * The file is input from outside: a line that is not such an example is reported by number.
 */
export function readBenchPairs(text: string): { readonly pairs: BenchPair[]; readonly skipped: number[] } {
	const pairs: BenchPair[] = [];
	const skipped: number[] = [];
	for (const [index, line] of text.split("\n").entries()) {
		if (line.trim() === "") continue;
		const pair = benchPair(line);
		if (pair === undefined) skipped.push(index + 1);
		else pairs.push(pair);
	}
	return { pairs, skipped };
}

function benchPair(line: string): BenchPair | undefined {
	let example: unknown;
	try {
		example = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof example !== "object" || example === null) return undefined;
	const messages = (example as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return undefined;
	const text = (role: string) => {
		const found = messages.find((each) => (each as { role?: unknown }).role === role) as
			| { content?: unknown }
			| undefined;
		return typeof found?.content === "string" ? found.content : undefined;
	};
	const message = text("user");
	const answer = text("assistant");
	if (message === undefined || answer === undefined) return undefined;
	const gold = parseLabel(answer);
	return gold.kind === "label" ? { message, gold: gold.relation } : undefined;
}

/**
 * Label every pair with `dreamer`; with `escalate`, a pair whose odds call for it is labelled again by that model,
 * whose answer stands when it parses. `progress` hears how many pairs are done.
 */
export async function runBench(
	pairs: readonly BenchPair[],
	dreamer: Labeler,
	escalate: Labeler | undefined,
	progress: (done: number) => void,
): Promise<{ readonly rows: BenchRow[]; readonly cost: number }> {
	const rows: BenchRow[] = [];
	let cost = 0;
	for (const pair of pairs) {
		const reply = await dreamer(pair.message);
		cost += reply.usage.cost;
		const first = parseLabel(reply.text);
		const dreamerRelation = first.kind === "label" ? first.relation : "unparsed";
		const escalated = shouldEscalate(reply.odds);
		let final: Relation | "unparsed" = dreamerRelation;
		if (escalated && escalate !== undefined) {
			const second = await escalate(pair.message);
			cost += second.usage.cost;
			const label = parseLabel(second.text);
			if (label.kind === "label") final = label.relation;
		}
		rows.push({ gold: pair.gold, dreamer: dreamerRelation, escalated, final });
		progress(rows.length);
	}
	return { rows, cost };
}

/** The bench's report: the dreamer alone, what its odds would escalate, and the result with the stronger model. */
export function benchReport(
	rows: readonly BenchRow[],
	names: { readonly dreamer: string; readonly judge: string | undefined },
	cost: number,
): string {
	const changes = rows.filter((row) => row.gold === "updates" || row.gold === "contradicts");
	const flagged = rows.filter((row) => row.escalated);
	const lines = [
		`${names.dreamer} on ${rows.length} pairs: ${scores(rows, (row) => row.dreamer)}`,
		`  recall: ${recalls(rows, (row) => row.dreamer)}`,
		`Escalation at P(updates) + P(contradicts) >= ${ESCALATE_AT}: ${flagged.length} pairs (${percent(flagged.length, rows.length)}), holding ${changes.filter((row) => row.escalated).length} of ${changes.length} real changes`,
	];
	if (names.judge !== undefined) {
		lines.push(
			`With ${names.judge} on the escalated pairs: ${scores(rows, (row) => row.final)}, $${cost.toFixed(4)} spent`,
			`  recall: ${recalls(rows, (row) => row.final)}`,
		);
	}
	return lines.join("\n");
}

type Pick = (row: BenchRow) => Relation | "unparsed";

function scores(rows: readonly BenchRow[], pick: Pick): string {
	const agree = rows.filter((row) => pick(row) === row.gold).length;
	return `agreement ${percent(agree, rows.length)}, macro-F1 ${macroF1(rows, pick).toFixed(2)}`;
}

// Over the relations the gold labels use: one that never occurs has no recall to average.
function macroF1(rows: readonly BenchRow[], pick: Pick): number {
	const present = RELATIONS.filter((relation) => rows.some((row) => row.gold === relation));
	if (present.length === 0) return 0;
	const f1 = present.map((relation) => {
		const truePositive = rows.filter((row) => row.gold === relation && pick(row) === relation).length;
		const predicted = rows.filter((row) => pick(row) === relation).length;
		const actual = rows.filter((row) => row.gold === relation).length;
		const precision = predicted === 0 ? 0 : truePositive / predicted;
		const recall = truePositive / actual;
		return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
	});
	return f1.reduce((sum, value) => sum + value, 0) / present.length;
}

function recalls(rows: readonly BenchRow[], pick: Pick): string {
	return RELATIONS.filter((relation) => rows.some((row) => row.gold === relation))
		.map((relation) => {
			const actual = rows.filter((row) => row.gold === relation);
			return `${relation} ${actual.filter((row) => pick(row) === relation).length}/${actual.length}`;
		})
		.join(", ");
}

function percent(part: number, whole: number): string {
	return whole === 0 ? "0%" : `${((100 * part) / whole).toFixed(1)}%`;
}
