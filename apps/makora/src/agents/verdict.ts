// The `finish` tool behind `await finish(...)` in a subagent's cell: the child's own claim about its work, kept until it
// ends and the host compares it with what its branch shows (`inspect.ts`).
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { describeProgress, TodosDoc, todoProgress } from "../todos.ts";
import { filled } from "./checks.ts";
import { AgentsDoc } from "./docs.ts";
import { identityOf } from "./family.ts";
import type { Evidence, Verdict } from "./types.ts";

const EvidenceSchema = union([
	filled(),
	obj({ ref: filled(), quote: opt(str()) }),
	obj({ command: filled(), result: str() }),
]);

const FinishParameters = obj({
	status: oneOf(["passed", "failed", "partial"] as const),
	summary: filled(),
	evidence: opt(
		arr(EvidenceSchema, {
			description: 'Strings, {"ref": "path:line", "quote": "text"} or {"command": "...", "result": "..."}',
		}),
	),
	changed_files: opt(arr(filled(), { description: "The files you changed, as paths from the repository's top" })),
});

/** The `finish` tool: only a subagent may call it, and calling it again replaces the verdict. */
export const finishTool: ToolRegistration<typeof FinishParameters> = defineTool({
	name: "finish",
	description:
		"A subagent states how its work ended, with evidence and the files it changed, before its final answer.",
	parameters: FinishParameters,
	structuredOutputSchema: unknown(),
	callers: ["tools"],
	async execute(args, api, context) {
		const self = await identityOf(api, api.conversationId, context);
		if (self === undefined) {
			throw new Error(
				"finish is for subagents: it reports a child's work to its parent. This conversation is not a subagent.",
			);
		}
		const verdict = parseVerdict(args);
		await api.commit(async (tx) => {
			const doc = await tx.doc(AgentsDoc, self.parentConversationId);
			const state = doc.agents[self.name]!.state.kind;
			if (state !== "running") throw new Error(`finish only counts while you run; ${self.name} is ${state}`);
			doc.runtime[self.name] = { ...doc.runtime[self.name]!, verdict };
		}, context);
		const items = (await api.snapshot(TodosDoc, api.conversationId, context))?.items ?? [];
		// The parent reads the list as it ends; the child sees here what that will say.
		const todos = items.length === 0 ? "" : ` Your parent will see todos ${describeProgress(todoProgress(items))}.`;
		const text = `verdict ${verdict.status} recorded: ${verdict.evidence.length} evidence, ${verdict.changedFiles.length} files claimed.${todos} Give your final answer now.`;
		return { output: [{ type: "text", text }], structuredOutput: verdict };
	},
});

/** The verdict `finish`'s arguments state. A `passed` verdict needs evidence: a claim of success with nothing behind it. */
export function parseVerdict(args: Static<typeof FinishParameters>): Verdict {
	const evidence = (args.evidence ?? []).map(evidenceOf);
	if (args.status === "passed" && evidence.length === 0) {
		throw new Error(
			'A "passed" verdict needs evidence: pass evidence=[...] with what you ran or read, or use "partial" or "failed"',
		);
	}
	return { status: args.status, summary: args.summary.trim(), evidence, changedFiles: args.changed_files ?? [] };
}

function evidenceOf(item: Static<typeof EvidenceSchema>): Evidence {
	if (typeof item === "string") return { kind: "note", text: item };
	if ("command" in item) return { kind: "command", command: item.command, result: item.result };
	return item.quote === undefined ? { kind: "ref", ref: item.ref } : { kind: "ref", ref: item.ref, quote: item.quote };
}
