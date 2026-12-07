// The `python` tool: runs one cell in the conversation's kernel and returns its result, or, for a cell still running
// after its detach delay, returns at once and leaves the cell to the session's CellHost (`cells.ts`).
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { Models, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineDoc,
	defineTool,
	type JsonObject,
	type NestedToolExecutionResult,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ImageProcessor, ReadToolDetails } from "@earendil-works/pi-durable/tools";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { imageModel } from "../images.ts";
import { describeExit, type Kernel, type KernelOutcome, MessageWaiting } from "../kernel/kernel.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { AgentAction, ExecuteResult, HostRequest } from "../kernel/protocol.ts";
import type { Pointers } from "../memory/pointers.ts";
import { CallLog, checkWrites } from "./call-log.ts";
import { finishCell } from "./cell-end.ts";
import { CellOutput } from "./cell-output.ts";
import { CellRun } from "./cell-run.ts";
import type { CellHost, CellRecord } from "./cells.ts";
import { answerDetached, type DetachedCell } from "./detached-calls.ts";
import type { CellKernel, CellSnapshot, PythonDetails } from "./details.ts";
import { changedFiles } from "./git-tree.ts";
import { apiReader, findRestorePoint, latestInput, type RestorePoint, recentEntries } from "./history.ts";
import { answerJob, type CellJobs, startedJobs } from "./job-calls.ts";
import type { JobRunner } from "./jobs.ts";
import { type LokiCell, LokiSession } from "./loki.ts";
import { SecretMasker } from "./secrets.ts";
import type { SteerWatch, UserSteers } from "./steers.ts";

/** Whether and where cells are snapshotted. */
export type SnapshotPolicy =
	/** An ephemeral session: nothing outlives the process. */
	| { readonly kind: "off" }
	| {
			readonly kind: "session";
			readonly sessionId: string;
			readonly blobDir: string;
			/** Read at each cell, so a settings change applies to the next one. */
			readonly enabled: () => boolean;
	  };

/** What the python tool runs on: the session's kernels and its snapshot policy. */
export interface PythonToolOptions {
	readonly kernels: KernelManager;
	readonly snapshots: SnapshotPolicy;
	/** The cwd of a conversation whose agent sets none. */
	readonly defaultCwd: string;
	/** Prepares the images a cell shows the model. */
	readonly images: ImageProcessor;
	/** The session's background jobs, which run `bash()` commands. */
	readonly jobs: JobRunner;
	/** The session's user steers, which end a cell's waits on jobs and children. */
	readonly steers: UserSteers;
	/** Lines naming the claims of memory about the files a cell wrote. */
	readonly pointers: Pointers;
	/** The session's detached cells: a cell outliving its delay goes on there and tells its conversation when it ends. */
	readonly cells: CellHost;
	/** Seconds a cell holds its tool call before it detaches, read at each cell. */
	readonly detachAfterSeconds: () => number;
	/** The models detached cells' `llm()` calls run on. */
	readonly models: Models;
}

const PythonParameters = obj({
	code: str({
		description:
			"Python source of one cell. Variables persist between cells; top-level `await` works; the value of a final expression is shown.",
	}),
	timeout: opt(num({ description: "Seconds before the cell is interrupted; default 600" })),
	detach_after: opt(
		num({
			description:
				"Seconds before a still-running cell detaches: the call returns, the cell runs on, and its result arrives as <cell_done>; default 10",
		}),
	),
});

// The longest a cell may hold its turn, whatever it asks: past this it detaches anyway.
const MAX_DETACH_AFTER_S = 3600;

const DEFAULT_TIMEOUT_S = 600;

/** Cells numbered per conversation, counted when a cell starts, so numbers survive crashes and restarts. */
const CellCount = defineDoc<{ cells: number }>({
	kind: "makora.python-cells",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ cells: 0 }),
	checkpointWhen: () => true,
});

/** The detach delay in seconds: the call's own, else the settings', at least one and at most an hour. */
function detachDelay(asked: number | undefined, options: PythonToolOptions): number {
	const seconds = asked === undefined || asked <= 0 ? options.detachAfterSeconds() : asked;
	return Math.min(Math.max(seconds, 1), MAX_DETACH_AFTER_S);
}

/** The `python` tool for one session. */
export function createPythonTool(options: PythonToolOptions): ToolRegistration<typeof PythonParameters, PythonDetails> {
	// The snapshot each conversation's kernel last saved or restored, the base its next snapshot compares against.
	const latest = new Map<ConversationId, CellSnapshot>();
	const loki = new LokiSession();
	return defineTool({
		name: "python",
		description:
			"Run Python in this conversation's persistent REPL. Files and shell through `await read/write/edit/bash(...)`, one model call through `await llm(...)`.",
		parameters: PythonParameters,
		callers: ["model"],
		// One kernel runs one cell at a time.
		executionMode: "sequential",
		execute: (args, api, context) =>
			runCell(
				args.code,
				{
					timeoutMs: (args.timeout ?? DEFAULT_TIMEOUT_S) * 1000,
					detachAfterMs: detachDelay(args.detach_after, options) * 1000,
				},
				options,
				latest,
				loki,
				api,
				context,
			),
	});
}

/** How long a cell may run: interrupted after `timeoutMs`, detached after `detachAfterMs`. */
type CellLimits = { readonly timeoutMs: number; readonly detachAfterMs: number };

async function runCell(
	code: string,
	limits: CellLimits,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	loki: LokiSession,
	api: ToolExecutionApi<PythonDetails>,
	context: Context,
): Promise<ToolExecutionResult<PythonDetails>> {
	const busy = options.cells.running(api.conversationId)[0];
	if (busy !== undefined) return busyResult(busy.cell);
	const cell = await api.commit(async (tx) => {
		const count = await tx.doc(CellCount, api.conversationId);
		count.cells += 1;
		return count.cells;
	}, context);
	const cwd = (await api.agent(context)).cwd ?? options.defaultCwd;
	const masker = new SecretMasker();
	const output = new CellOutput(api, masker);
	let { kernel, fresh } = await options.kernels.acquire(api.conversationId, cwd, context);
	if (fresh) {
		const prepared = await prepareKernel(kernel, cwd, options, latest, api, context).catch(async (error: unknown) => {
			// Left running unrestored, the kernel would serve the next cell, whose snapshot would replace the restore
			// point with an empty namespace.
			kernel.kill();
			await kernel.exited;
			throw error;
		});
		kernel = prepared.kernel;
		if (prepared.notice !== undefined) output.notice(prepared.notice);
	}
	const base: CellKernel = { cell, python: kernel.python, dill: kernel.dill, cwd: kernel.cwd };
	await api.details({ kernel: base }, context);
	const calls = new CallLog(masker);
	const guard = await loki.open(kernel.cwd);
	const run = new CellRun(api, options, context);
	const jobs: CellJobs = {
		runner: options.jobs,
		cwd: kernel.cwd,
		started: [],
		live: [],
		publish: () => (run.detached ? Promise.resolve() : api.details({ kernel: base, liveBash: jobs.live }, context)),
		watch: () => run.watch(),
	};
	const detached: Omit<DetachedCell, "harness"> = {
		models: options.models,
		conversationId: api.conversationId,
		env: new NodeExecutionEnv({ cwd: kernel.cwd }),
		calls,
		loki: guard,
		jobs,
	};
	const execution = kernel.execute(
		code,
		limits.timeoutMs,
		{
			stream: (_stream, text) => output.add(text),
			hostRequest: (request) =>
				run.detached
					? answerDetached(request, { ...detached, harness: run.harness() }, run.context)
					: run.attached(request, () =>
							answerHost(request, calls, output, guard, jobs, options.images, api, context),
						),
		},
		run.context,
	);
	const finish = (outcome: KernelOutcome<ExecuteResult>) =>
		finishCell(
			{ kernel, cell, base, outcome, output, calls, guard, jobs, masker },
			options,
			latest,
			api.conversationId,
		);
	if ((await run.until(execution, limits.detachAfterMs)) === "ended") {
		const { content, isError, details } = await finish(await execution);
		return { output: content, isError, details };
	}
	output.detach();
	const record: CellRecord = {
		id: `cell-${cell}`,
		cell,
		conversationId: api.conversationId,
		code: firstLine(code),
		startedAt: Date.now(),
		state: { kind: "detached" },
	};
	await options.cells.detach(
		record,
		execution.then(async (outcome) => {
			const ended = await finish(outcome);
			return {
				status: outcome.kind === "died" ? "error" : outcome.value.status,
				output: contentText(ended.content),
				kernel: ended.details.kernel,
				...(ended.details.calls === undefined ? {} : { calls: ended.details.calls }),
				...(ended.details.snapshot === undefined ? {} : { snapshot: ended.details.snapshot }),
			};
		}),
	);
	return {
		output: [{ type: "text", text: detachedText(cell, limits.detachAfterMs, output.sofar()) }],
		details: { kernel: base, ...calls.details(), ...startedJobs(jobs), detached: true },
	};
}

/** A python call while the conversation's kernel runs a detached cell: refused at once instead of queued behind it. */
function busyResult(cell: number): ToolExecutionResult<PythonDetails> {
	return {
		output: [
			{
				type: "text",
				text: `Cell ${cell} is still running in the background (detached); its result arrives as <cell_done>. The REPL is busy until then: end your turn, or work on without it.`,
			},
		],
		isError: true,
	};
}

function detachedText(cell: number, afterMs: number, sofar: string): string {
	const lines = [
		`Cell ${cell} was still running after ${afterMs / 1000} s, so it continues in the background; its end (with its output) arrives as a <cell_done id="cell-${cell}"> message. The REPL is busy until then.`,
	];
	if (sofar !== "") lines.push(`Output so far:\n${sofar}`);
	return lines.join("\n");
}

function firstLine(code: string): string {
	return (
		code
			.split("\n")
			.find((line) => line.trim() !== "")
			?.trim() ?? ""
	);
}

function contentText(content: ToolResultMessage["content"]): string {
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Bring a new kernel to the state the transcript last committed: restore the newest snapshot on this branch, and say
 * what the model should know. A kernel that dies while restoring is replaced by an empty one.
 */
async function prepareKernel(
	kernel: Kernel,
	cwd: string,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	api: ToolExecutionApi<PythonDetails>,
	context: Context,
): Promise<{ readonly kernel: Kernel; readonly notice?: string }> {
	latest.delete(api.conversationId);
	const point = await findRestorePoint(api, context);
	const policy = options.snapshots;
	if (point.kind === "first") return { kernel };
	if (policy.kind === "off" || !policy.enabled()) {
		return { kernel, notice: "Kernel restarted empty: variables of earlier cells were lost (snapshots are off)." };
	}
	if (point.kind === "lost") {
		return {
			kernel,
			notice: "Kernel restarted empty: no earlier cell saved a snapshot, so their variables were lost.",
		};
	}
	const { snapshot, kernel: saved } = point.details;
	const outcome = await kernel.restore(policy.blobDir, snapshot);
	if (outcome.kind === "died") {
		const fresh = await options.kernels.acquire(api.conversationId, cwd, context);
		const why = `restoring the snapshot of cell ${saved.cell} killed the kernel (${describeExit(outcome.exit)})`;
		return { kernel: fresh.kernel, notice: `Kernel restarted empty: ${why}; variables were lost.` };
	}
	latest.set(api.conversationId, snapshot);
	options.kernels.report(api.conversationId, {
		state: "restored",
		variables: outcome.value.restored.length,
		snapshotCell: saved.cell,
	});
	// Which files changed is a hint for the model; failing to compare (an unreadable file) leaves it out.
	const files =
		saved.tree === undefined ? undefined : await changedFiles(kernel.cwd, saved.tree).catch(() => undefined);
	return { kernel, notice: restoreNotice(point, outcome.value.restored, outcome.value.failed, files) };
}

function restoreNotice(
	point: Extract<RestorePoint, { kind: "snapshot" }>,
	restored: readonly string[],
	failed: readonly { readonly name: string; readonly reason: string }[],
	files: readonly string[] | undefined,
): string {
	const { cell } = point.details.kernel;
	const lines = [
		`Kernel restarted. Variables restored to after cell ${cell}: ${restored.length === 0 ? "none" : restored.join(", ")}.`,
	];
	if (files !== undefined && files.length > 0) {
		lines.push(`Files changed since cell ${cell} (not restored): ${files.join(", ")}`);
	}
	const dropped = point.details.snapshot.dropped;
	if (dropped.length > 0) {
		lines.push(`Dropped: ${dropped.map((each) => `${each.name} (${each.reason.replace("_", " ")})`).join(", ")}`);
	}
	if (failed.length > 0) lines.push(`Failed: ${failed.map((each) => `${each.name} (${each.reason})`).join(", ")}`);
	return lines.join("\n");
}

async function answerHost(
	request: HostRequest,
	calls: CallLog,
	output: CellOutput,
	loki: LokiCell,
	jobs: CellJobs,
	images: ImageProcessor,
	api: ToolExecutionApi,
	context: Context,
): Promise<unknown> {
	switch (request.method) {
		// The kernel's params are wire input; executeTool validates them against the tool's schema.
		case "tool": {
			const { name } = request.params;
			const args = request.params.args as JsonObject;
			await checkWrites(name, args, loki, calls);
			if (name === "read" && args.offset === undefined && args.limit === undefined) {
				return readWhole(args, request.requestId, calls, api, context);
			}
			const done = await nestedTool(name, args, request.requestId, calls, api, context);
			// Durable's schema accepted the arguments of a call that ran, so a write's path is a string.
			if ((name === "write" || name === "edit") && typeof args.path === "string") calls.wrote(args.path);
			return done.structuredOutput ?? "";
		}
		case "llm":
			return (
				(await nestedTool("llm", request.params as JsonObject, request.requestId, calls, api, context))
					.structuredOutput ?? ""
			);
		case "ctx":
			return request.params.what === "input"
				? latestInput(apiReader(api), context)
				: recentEntries(apiReader(api), request.params.limit, context);
		case "agents":
			return answerAgents(request.params, request.requestId, calls, jobs, api, context);
		case "quiz":
			return (
				(await nestedTool("quiz_publish", request.params as JsonObject, request.requestId, calls, api, context))
					.structuredOutput ?? ""
			);
		case "memory":
			return (
				(await nestedTool("memory", request.params as JsonObject, request.requestId, calls, api, context))
					.structuredOutput ?? ""
			);
		case "show":
			// `data` is the kernel's base64, decoded and sniffed before Photon reads it.
			return output.show(request.params.data, imageModel((await api.agent(context)).model, api.models), images);
		case "job":
			return answerJob(request.params, jobs, loki, calls, api.conversationId, context);
	}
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
