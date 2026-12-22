// Plan review: the model hands a finished plan to the user with `plan_ready(path)`, and the user approves it or asks
// for changes in the TUI's review screen. The review is a document per conversation; an answer changes it, plan mode
// and the todo list in the commit that admits the answer's message.
import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { type ConversationId, defineDoc, defineTool, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { identityOf } from "../agents/family.ts";
import { setTodos, setTodosIntent, type TodoSeed } from "../todos.ts";
import { PlanModeDoc } from "./plan-mode.ts";

/** Where a conversation's plan review stands: none asked, waiting on the user, or the user's answer. */
export type PlanReview =
	| { readonly kind: "none" }
	| { readonly kind: "pending"; readonly path: string; readonly at: number }
	| { readonly kind: "approved"; readonly path: string; readonly at: number }
	| { readonly kind: "revise"; readonly path: string; readonly at: number; readonly feedback: string };

/**
 * The user's answer to the pending review `at` of the plan at `path`: approve it, with the todo items its slices give,
 * or keep planning with what should change.
 */
export type PlanAnswer =
	| {
			readonly kind: "approve";
			readonly path: string;
			readonly at: number;
			readonly slices: readonly TodoSeed[];
			/** The plan's title, which names the seeded todo list; absent when the plan has no `# ` heading. */
			readonly title?: string;
	  }
	| { readonly kind: "revise"; readonly path: string; readonly at: number; readonly feedback: string };

/** `makora.plan-review` on a conversation: the review of the plan its model handed over last. */
export const PlanReviewDoc = defineDoc<{ review: PlanReview }>({
	kind: "makora.plan-review",
	version: 1,
	scope: "conversation",
	history: "latest",
	// A fork is a new thread of work; a review pending in its parent is not its to answer.
	fork: "initial",
	initial: () => ({ review: { kind: "none" } }),
	checkpointWhen: () => true,
});

/** What `plan_ready` needs: the session's plans folder, and whether a user can review a plan (the TUI). */
export interface PlanReadyOptions {
	readonly dir: string;
	readonly reviewer: boolean;
}

/** What `plan_ready` answers where nobody can review the plan: print mode, or a subagent. */
export const NO_REVIEWER = "no reviewer here; plan mode stays on";

const PlanReadyParameters = obj({ path: str() });

/**
 * The `plan_ready` tool, callable from cells only: checks that `path` is a file under the plans folder and records
 * the review as pending, so the TUI opens its review screen. Returns at once; the user's answer arrives as the next
 * message.
 */
export function createPlanReadyTool(options: PlanReadyOptions): ToolRegistration<typeof PlanReadyParameters> {
	return defineTool({
		name: "plan_ready",
		description: "Hand the finished plan at `path`, a file under the session's plans folder, to the user for review.",
		parameters: PlanReadyParameters,
		// The cell's helper returns the answer as a string.
		structuredOutputSchema: str(),
		callers: ["tools"],
		async execute(args, api, context) {
			const path = planFile(args.path, options.dir);
			if (!options.reviewer || (await identityOf(api, api.conversationId, context)) !== undefined)
				return text(NO_REVIEWER);
			await api.commit(async (tx) => {
				(await tx.doc(PlanReviewDoc, api.conversationId)).review = { kind: "pending", path, at: Date.now() };
			}, context);
			return text(
				`The plan ${path} is with the user for review. End your turn now; their answer arrives as your next message.`,
			);
		},
	});
}

/**
 * `path` resolved, when it names a file inside `dir`; throws naming the rule otherwise. `path` is a cell's argument,
 * the trust boundary: the helper sends it absolute, and the file may be gone or never written.
 */
export function planFile(path: string, dir: string): string {
	const root = resolve(dir);
	const file = resolve(root, path);
	if (!file.startsWith(`${root}${sep}`)) throw new Error(`plan_ready: the plan must be under ${root}, not ${file}`);
	if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`plan_ready: no plan file at ${file}`);
	return file;
}

function text(message: string) {
	return { output: [{ type: "text" as const, text: message }], structuredOutput: message };
}

/** The message an answer sends the model. */
export function answerMessage(answer: PlanAnswer): string {
	return answer.kind === "approve"
		? `Plan approved: implement ${answer.path}.`
		: `Keep planning ${answer.path}: ${answer.feedback}`;
}

/**
 * Record `answer` on conversation `conversationId` inside `tx`, the commit that admits its message, so a restart sees
 * both or neither: approving turns plan mode off and seeds the todo list from the plan's slices (a plan without any
 * leaves the list alone). Throws when the review is no longer the pending one answered, as after a second Enter.
 */
export async function recordAnswer(tx: Tx, conversationId: ConversationId, answer: PlanAnswer): Promise<void> {
	const doc = await tx.doc(PlanReviewDoc, conversationId);
	if (doc.review.kind !== "pending" || doc.review.at !== answer.at)
		throw new Error(`the review of ${answer.path} was already answered`);
	if (answer.kind === "revise") {
		doc.review = { kind: "revise", path: answer.path, at: answer.at, feedback: answer.feedback };
		return;
	}
	doc.review = { kind: "approved", path: answer.path, at: answer.at };
	(await tx.doc(PlanModeDoc, conversationId)).on = false;
	if (answer.slices.length > 0) await setTodos(tx, conversationId, answer.slices);
	if (answer.title !== undefined) await setTodosIntent(tx, conversationId, answer.title);
}

/** The plan's title: its first `# ` heading, trimmed, or undefined when it has none. */
export function planTitle(markdown: string): string | undefined {
	const line = markdown.split("\n").find((each) => /^#\s+\S/.test(each));
	return line === undefined ? undefined : line.replace(/^#\s+/, "").trim();
}

/** What a slice without a "Done when:" line is done by. */
export const SLICE_DONE_DEFAULT = "the plan's Checks for this slice pass";

/**
 * The todo items of the plan `markdown`: one per numbered item of its "Slices" section, its "Done when:" text the
 * item's `doneWhen`. Lines indented under an item belong to it.
 */
export function planSlices(markdown: string): TodoSeed[] {
	const lines = markdown.split("\n");
	const start = lines.findIndex((line) => /^#{1,6}\s+slices\b/i.test(line.trim()));
	if (start === -1) return [];
	const items: string[][] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^#{1,6}\s/.test(line)) break;
		const item = line.match(/^\d+[.)]\s+(.*)$/);
		if (item !== null) items.push([item[1]!]);
		else if (/^\s+\S/.test(line)) items.at(-1)?.push(line.trim().replace(/^[-*]\s+/, ""));
	}
	return items.map((parts, index) => sliceSeed(parts.join(" "), index + 1));
}

function sliceSeed(item: string, number: number): TodoSeed {
	// Bold markers say nothing in a todo row, and `**Done when:**` must split like `Done when:`.
	const [text = "", doneWhen = ""] = item.replace(/\*\*/g, "").split(/\s*done when:\s*/i);
	return {
		text: text.trim() === "" ? `Slice ${number}` : text.trim(),
		doneWhen: doneWhen.trim() === "" ? SLICE_DONE_DEFAULT : doneWhen.trim(),
	};
}
