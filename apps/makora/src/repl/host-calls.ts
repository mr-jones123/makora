// A cell's calls into makora while it holds its tool call: each one a nested Durable call of the python tool, recorded
// in the cell's details, except `bash()`, which runs on the session's background jobs.
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonObject, NestedToolExecutionResult, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ImageProcessor, ReadToolDetails } from "@earendil-works/pi-durable/tools";
import { imageModel } from "../images.ts";
import { MessageWaiting } from "../kernel/kernel.ts";
import type { AgentAction, HostRequest } from "../kernel/protocol.ts";
import { type CallLog, checkWrites } from "./call-log.ts";
import type { CellOutput } from "./cell-output.ts";
import { apiReader, latestInput, recentEntries } from "./history.ts";
import { answerJob, type CellJobs } from "./job-calls.ts";
import type { LokiCell } from "./loki.ts";
import type { PlanGuard } from "./plan-mode.ts";
import type { SteerWatch } from "./steers.ts";

/** Answer one host request of an attached cell through its tool call's `api`. */
export async function answerHost(
	request: HostRequest,
	calls: CallLog,
	output: CellOutput,
	loki: LokiCell,
	plan: PlanGuard,
	jobs: CellJobs,
	images: ImageProcessor,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	switch (request.method) {
		case "tool":
			return answerTool(request, calls, loki, plan, api, context);
		// The kernel's params are wire input; executeTool validates them against the tool's schema.
		case "llm":
		case "quiz":
		case "memory":
		case "todos":
		case "planReady":
			return (
				(
					await nestedTool(
						SINGLE_TOOLS[request.method],
						request.params as JsonObject,
						request.requestId,
						calls,
						api,
						context,
					)
				).structuredOutput ?? ""
			);
		case "ctx":
			return request.params.what === "input"
				? latestInput(apiReader(api), context)
				: recentEntries(apiReader(api), request.params.limit, context);
		case "agents":
			return answerAgents(request.params, request.requestId, calls, jobs, api, context);
		case "show":
			// `data` is the kernel's base64, decoded and sniffed before Photon reads it.
			return output.show(request.params.data, imageModel((await api.agent(context)).model, api.models), images);
		case "job":
			return answerJob(request.params, jobs, loki, plan, calls, api.conversationId, context);
	}
}

// The host methods that are one nested call of one tool.
const SINGLE_TOOLS = {
	llm: "llm",
	quiz: "quiz_publish",
	memory: "memory",
	todos: "todos",
	planReady: "plan_ready",
} as const;

/**
 * `read`, `write`, `edit` or another tool a cell names: checked by plan mode and Loki first, a whole-file read paged
 * through.
 */
async function answerTool(
	request: Extract<HostRequest, { method: "tool" }>,
	calls: CallLog,
	loki: LokiCell,
	plan: PlanGuard,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	const { name } = request.params;
	// The kernel's params are wire input; executeTool validates them against the tool's schema.
	const args = request.params.args as JsonObject;
	await checkWrites(name, args, loki, plan, calls);
	if (name === "read" && args.offset === undefined && args.limit === undefined) {
		return readWhole(args, request.requestId, calls, api, context);
	}
	const done = await nestedTool(name, args, request.requestId, calls, api, context);
	// Durable's schema accepted the arguments of a call that ran, so a write's path is a string.
	if ((name === "write" || name === "edit") && typeof args.path === "string") calls.wrote(args.path);
	return done.structuredOutput ?? "";
}

// Each subagent action is one nested call of an agents tool; reads share the `agents` tool.
const AGENT_TOOLS: Readonly<Record<AgentAction, (args: JsonObject) => readonly [string, JsonObject]>> = {
	spawn: (args) => ["spawn", args],
	collect: (args) => ["collect", args],
	send: (args) => ["send", args],
	merge: (args) => ["merge", args],
	stop: (args) => ["stop", args],
	remove: (args) => ["remove", args],
	finish: (args) => ["finish", args],
	list: (args) => ["agents", { ...args, action: "list" }],
	get: (args) => ["agents", { ...args, action: "get" }],
	recent: (args) => ["agents", { ...args, action: "recent" }],
};

/** One subagent action of a cell, as one nested call of an agents tool. */
async function answerAgents(
	request: Extract<HostRequest, { method: "agents" }>["params"],
	key: string,
	calls: CallLog,
	jobs: CellJobs,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	// The kernel's args are wire input; executeTool validates them against the tool's schema.
	const [name, params] = AGENT_TOOLS[request.action](request.args as JsonObject);
	if (request.action === "collect") return collect(params, key, calls, await jobs.watch(), api, context);
	return (await nestedTool(name, params, key, calls, api, context)).structuredOutput ?? "";
}

// `collect` parks until its children finish. A message from the user ends the wait: the nested call, cancelled only as a
// wait, is aborted once the cell ends, and the children run on.
async function collect(
	args: JsonObject,
	key: string,
	calls: CallLog,
	watch: SteerWatch,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	try {
		if (!watch.signal.aborted) {
			const done = await nestedTool("collect", args, key, calls, api, withAbortSignal(watch.signal, context));
			return done.structuredOutput ?? "";
		}
	} catch (error) {
		if (!watch.signal.aborted || context.abortSignal?.aborted === true) throw error;
	} finally {
		watch.stop();
	}
	throw new MessageWaiting(
		"A message from the user is waiting: end this cell to read it. The children run on; each reports back as an <agent_result> message.",
	);
}

// Durable's read stops at its line and byte limits and says so only in a diagnostic, which a program never sees, so
// `await read(path)` follows the continuation offsets to the end of the file. A line over the byte limit cannot be
// continued, and is refused rather than cut.
async function readWhole(
	args: JsonObject,
	key: string,
	calls: CallLog,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	let text = "";
	for (let offset: number | undefined; ; ) {
		const page =
			offset === undefined
				? await nestedTool("read", args, key, calls, api, context)
				: await nestedTool("read", { ...args, offset }, `${key}@${offset}`, calls, api, context);
		// An image comes back as it is.
		if (typeof page.structuredOutput !== "string") return page.structuredOutput ?? "";
		// Written by Durable's read tool.
		const truncation = (page.details as ReadToolDetails | undefined)?.truncation;
		if (truncation?.firstLineExceedsLimit) {
			throw new Error(`${String(args.path)}: line ${offset ?? 1} is over read's ${truncation.maxBytes}-byte limit`);
		}
		if (truncation?.truncated !== true) return text + page.structuredOutput;
		// A cut page ends at a line break, which it leaves out.
		text += `${page.structuredOutput}\n`;
		offset = (offset ?? 1) + truncation.outputLines;
	}
}

// A tool error without a value for programs becomes a `HostError` in the cell; one with a value (bash's exit code)
// is the program's to read.
async function nestedTool(
	name: string,
	args: JsonObject,
	key: string,
	calls: CallLog,
	api: ToolExecutionApi,
	context: Context,
): Promise<NestedToolExecutionResult> {
	const result = await api.executeTool(name, args, context, { key });
	calls.add(name, args, result);
	if (result.isError && result.structuredOutput === undefined) {
		throw new Error(result.diagnostics.map((diagnostic) => diagnostic.message).join("\n") || `${name} failed`);
	}
	return result;
}
