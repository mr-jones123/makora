// The host calls of a detached cell: once a cell outlives its tool call, its requests are answered here, by the
// session, instead of through the tool call's nested Durable calls, which close when the tool call returns. Files and
// `llm` run directly, through the same tools and model a nested call would use; shell commands stay on the session's
// background jobs; agents, memory, todos, plan_ready, quiz and images are refused, as each needs a recorded Durable step.
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
	Agent,
	ConversationId,
	Harness,
	JsonObject,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { HostRequest } from "../kernel/protocol.ts";
import { type CallLog, checkWrites } from "./call-log.ts";
import { type EntryReader, latestInput, recentEntries } from "./history.ts";
import { answerJob, type CellJobs } from "./job-calls.ts";
import { llmTool } from "./llm-tool.ts";
import type { LokiCell } from "./loki.ts";
import type { PlanGuard } from "./plan-mode.ts";

/** What a detached cell's calls run on: the session's harness, the cell's folder, and its guards and logs. */
export type DetachedCell = {
	readonly harness: Harness;
	readonly models: Models;
	readonly conversationId: ConversationId;
	readonly env: ExecutionEnv;
	readonly calls: CallLog;
	readonly loki: LokiCell;
	readonly plan: PlanGuard;
	readonly jobs: CellJobs;
};

/** Answer one host request of a detached cell, or raise why it cannot be answered there. */
export function answerDetached(request: HostRequest, cell: DetachedCell, context: Context): Promise<unknown> {
	// One handler per method; `satisfies` keeps the table total over the protocol's methods.
	const handler = HANDLERS[request.method] as (
		request: HostRequest,
		cell: DetachedCell,
		context: Context,
	) => Promise<unknown>;
	return handler(request, cell, context);
}

type Handlers = {
	readonly [M in HostRequest["method"]]: (
		request: Extract<HostRequest, { method: M }>,
		cell: DetachedCell,
		context: Context,
	) => Promise<unknown>;
};

const HANDLERS = {
	tool: answerFileTool,
	// The kernel's params are wire input; the `llm` tool validates what it reads, as its nested call would.
	llm: (request, cell, context) => runTool("llm", request.params as JsonObject, cell, context),
	ctx: (request, cell, context) => {
		const reader = harnessReader(cell.harness, cell.conversationId);
		return request.params.what === "input"
			? latestInput(reader, context)
			: recentEntries(reader, request.params.limit, context);
	},
	job: (request, cell, context) =>
		answerJob(request.params, cell.jobs, cell.loki, cell.plan, cell.calls, cell.conversationId, context),
	agents: async (request) => {
		throw refused(`${request.params.action}()`);
	},
	memory: async () => {
		throw refused("memory");
	},
	todos: async () => {
		throw refused("todos");
	},
	planReady: async () => {
		throw refused("plan_ready");
	},
	quiz: async () => {
		throw refused("quiz");
	},
	show: async () => {
		throw refused("show()");
	},
} satisfies Handlers;

/** `read`, `write` or `edit` on the cell's folder, checked by plan mode and Loki first, as a nested call would be. */
async function answerFileTool(
	request: Extract<HostRequest, { method: "tool" }>,
	cell: DetachedCell,
	context: Context,
): Promise<unknown> {
	const { name } = request.params;
	// The kernel's args are wire input; each tool validates what it reads, as its nested call would.
	const args = request.params.args as JsonObject;
	if (name !== "read" && name !== "write" && name !== "edit") throw refused(`${name}()`);
	await checkWrites(name, args, cell.loki, cell.plan, cell.calls);
	const result = await runTool(name, args, cell, context);
	if ((name === "write" || name === "edit") && typeof args.path === "string") cell.calls.wrote(args.path);
	return result;
}

function refused(call: string): Error {
	return new Error(`${call} is not available in a detached cell: run it in a new cell once this one has ended`);
}

const TOOLS: Readonly<Record<string, ToolRegistration>> = { llm: llmTool };

/**
 * Run tool `name` as its nested call would, through its own `execute()` with the little of the api it reads: the
 * folder, the conversation's agent and the models. A result with an error becomes the cell's `HostError`.
 */
async function runTool(name: string, args: JsonObject, cell: DetachedCell, context: Context): Promise<unknown> {
	const agent = await (await cell.harness.conversation(cell.conversationId, context))?.agent(context);
	if (agent === undefined) throw new Error(`conversation ${cell.conversationId} is gone`);
	const tool = TOOLS[name] ?? agent.callable.find((each) => each.name === name);
	if (tool === undefined) throw new Error(`${name} is not a tool of this conversation`);
	const started = Date.now();
	let result: ToolExecutionResult;
	try {
		result = (await tool.execute(args, toolApi(agent, cell), context)) as ToolExecutionResult;
	} catch (error) {
		cell.calls.add(name, args, { isError: true, durationMs: Date.now() - started });
		throw error;
	}
	cell.calls.add(name, args, { isError: result.isError === true, durationMs: Date.now() - started });
	if (result.isError === true) {
		const text = (result.diagnostics ?? []).map((diagnostic) => diagnostic.message).join("\n");
		throw new Error(text || `${name} failed`);
	}
	return result.structuredOutput ?? outputText(result);
}

function outputText(result: ToolExecutionResult): string {
	return (result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

// File tools read only `env`, `agent` and `models`; `llm` also `now`. The rest belongs to a tool call, which a detached
// cell no longer has: a tool that reaches for it fails loudly instead of acting on a closed call.
function toolApi(agent: Agent, cell: DetachedCell): ToolExecutionApi {
	const missing = (what: string) => (): never => {
		throw new Error(`a detached cell's call cannot use ${what}`);
	};
	const api = {
		conversationId: cell.conversationId,
		env: cell.env,
		models: cell.models,
		agent: async () => agent,
		now: () => Date.now(),
		output: () => {},
		outputWindow: undefined,
		diagnostic: () => {},
		details: async () => {},
		commit: missing("commit"),
		executeTool: missing("nested tools"),
	};
	// Cast: TypeScript cannot say "an api for tools that read only these fields"; read.ts, write.ts, edit.ts and
	// llm-tool.ts read nothing else, and anything else throws above rather than act on a closed call.
	return api as unknown as ToolExecutionApi;
}

/** A conversation's entries read through the session, for a cell whose tool call has returned. */
function harnessReader(harness: Harness, conversationId: ConversationId): EntryReader {
	return {
		conversationId,
		page: async (cursor, context) => {
			const conversation = await harness.conversation(conversationId, context);
			if (conversation === undefined) throw new Error(`conversation ${conversationId} is gone`);
			return conversation.entries({ order: "descending" }, 100, cursor, context);
		},
	};
}
