// Plan review: the model hands a finished plan to the user with `plan_ready(path)`, and the user approves it or asks
// for changes in the TUI's review screen. The review is a document per conversation; an answer changes it, plan mode
// and the todo list in the commit that admits the answer's message.
import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { defineDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { identityOf } from "../agents/family.ts";

/** Where a conversation's plan review stands: none asked, waiting on the user, or the user's answer. */
export type PlanReview =
	| { readonly kind: "none" }
	| { readonly kind: "pending"; readonly path: string; readonly at: number }
	| { readonly kind: "approved"; readonly path: string; readonly at: number }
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
