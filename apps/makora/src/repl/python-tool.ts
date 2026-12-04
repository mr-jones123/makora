// The `python` tool: runs one cell in the conversation's kernel, answers the kernel's host requests through Durable,
// and returns the result with references to the cell's snapshot and worktree tree, which Durable commits with it.
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import type { ImageContent, ToolResultMessage } from "@earendil-works/pi-ai";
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
import type { ImageProcessor, ReadToolDetails } from "@earendil-works/pi-durable/tools";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { describeImage, type ImageModel, imageModel, MAX_IMAGES, prepareImage } from "../images.ts";
import { describeExit, type Kernel } from "../kernel/kernel.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { AgentAction, ExecuteResult, HostRequest, JobRequest, SnapshotManifest } from "../kernel/protocol.ts";
import {
	type CellKernel,
	type CellSnapshot,
	type LiveBashCall,
	MAX_RECORDED_CALLS,
	type NestedCall,
	type PythonDetails,
	variableCount,
} from "./details.ts";
import { captureTree, changedFiles } from "./git-tree.ts";
import { findRestorePoint, latestInput, type RestorePoint, recentEntries } from "./history.ts";
import type { JobRecord, JobRunner } from "./jobs.ts";
import { type LokiCell, LokiSession } from "./loki.ts";
import { SecretMasker } from "./secrets.ts";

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
}

const PythonParameters = obj({
	code: str({
		description:
			"Python source of one cell. Variables persist between cells; top-level `await` works; the value of a final expression is shown.",
	}),
	timeout: opt(num({ description: "Seconds before the cell is interrupted; default 600" })),
});

const DEFAULT_TIMEOUT_S = 600;

/** A variable whose pickle is larger is dropped from the snapshot as `over_cap`. */
export const MAX_VARIABLE_BYTES = 64 * 1024 * 1024;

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
			runCell(args.code, (args.timeout ?? DEFAULT_TIMEOUT_S) * 1000, options, latest, loki, api, context),
	});
}

async function runCell(
	code: string,
	timeoutMs: number,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	loki: LokiSession,
	api: ToolExecutionApi<PythonDetails>,
	context: Context,
): Promise<ToolExecutionResult<PythonDetails>> {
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
	const jobs: CellJobs = {
		runner: options.jobs,
		cwd: kernel.cwd,
		started: [],
		live: [],
		publish: () => api.details({ kernel: base, liveBash: jobs.live }, context),
	};
	const outcome = await kernel.execute(
		code,
		timeoutMs,
		{
			stream: (_stream, text) => output.add(text),
			hostRequest: (request) => answerHost(request, calls, output, guard, jobs, options.images, api, context),
		},
		context,
	);
	await guard.finish();
	if (outcome.kind === "died") {
		const crash = outcome.stderr.trim();
		const text = `kernel died (${describeExit(outcome.exit)}) during cell ${cell}${crash ? `\n${tail(crash, 2_000)}` : ""}`;
		const content = output.result(text, guard.notes);
		return {
			output: content,
			isError: true,
			details: { kernel: base, ...calls.details(), ...guards(masker, guard), ...startedJobs(jobs) },
		};
	}
	const result = outcome.value;
	options.kernels.report(api.conversationId, { peakRssBytes: result.maxRssBytes });
	const saved = await saveCell(kernel, cell, options, latest, api.conversationId);
	const content = output.result(describeResult(cell, result, saved.problem), guard.notes);
	return {
		output: content,
		isError: result.status !== "ok",
		details: {
			kernel: saved.tree === undefined ? base : { ...base, tree: saved.tree },
			...(saved.snapshot === undefined ? {} : { snapshot: saved.snapshot }),
			...calls.details(),
			...guards(masker, guard),
			...startedJobs(jobs),
			...(result.status === "interrupted" ? { interrupted: true } : {}),
		},
	};
}

/** The jobs a cell left running in the background, for its details. */
function startedJobs(jobs: CellJobs): Pick<PythonDetails, "jobs"> {
	return jobs.started.length === 0 ? {} : { jobs: jobs.started };
}

/** The cell's guard counts for its details; left out when nothing was masked, refused or noted. */
function guards(masker: SecretMasker, loki: LokiCell): Pick<PythonDetails, "guards"> {
	const counts = {
		...(masker.masked === 0 ? {} : { secretsMasked: masker.masked }),
		...(loki.refused === 0 ? {} : { lokiRefused: loki.refused }),
		...(loki.notes.length === 0 ? {} : { lokiNotes: loki.notes.length }),
	};
	return Object.keys(counts).length === 0 ? {} : { guards: counts };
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

/** What the end of a cell saved: its snapshot and tree when snapshots are on, or why not. */
type SavedCell = { readonly snapshot?: CellSnapshot; readonly tree?: string; readonly problem?: string };

async function saveCell(
	kernel: Kernel,
	cell: number,
	options: PythonToolOptions,
	latest: Map<ConversationId, CellSnapshot>,
	conversationId: ConversationId,
): Promise<SavedCell> {
	const policy = options.snapshots;
	if (policy.kind === "off" || !policy.enabled()) {
		options.kernels.report(conversationId, { state: "running" });
		return {};
	}
	const previous = latest.get(conversationId);
	const outcome = await kernel.snapshot(policy.blobDir, previous, MAX_VARIABLE_BYTES);
	if (outcome.kind === "died") {
		return { problem: `kernel died (${describeExit(outcome.exit)}) while saving the snapshot of cell ${cell}` };
	}
	// The kernel's manifest is parsed JSON; the protocol types it with readonly arrays, which are not JsonValue.
	const manifest = outcome.value as JsonRepresentation<SnapshotManifest>;
	// Blobs and the tree are written before the result that references them is committed.
	const snapshot: CellSnapshot = {
		id: `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}`,
		...(previous === undefined ? {} : { parent: previous.id }),
		...manifest,
	};
	latest.set(conversationId, snapshot);
	options.kernels.report(conversationId, {
		state: "running",
		variables: variableCount(manifest),
		snapshotCell: cell,
	});
	const tree = await captureTree(kernel.cwd, `refs/makora/${policy.sessionId}/${conversationId}`).catch(
		() => undefined,
	);
	return tree === undefined ? { snapshot } : { snapshot, tree };
}

function describeResult(cell: number, result: ExecuteResult, problem: string | undefined): string {
	const parts: string[] = [];
	if (result.value !== undefined) parts.push(`Out: ${tail(result.value, 4_000)}`);
	if (result.status === "interrupted") parts.push(`cell ${cell} ${result.error?.message ?? "interrupted"}`);
	if (result.error !== undefined) parts.push(tail(result.error.traceback.trimEnd(), 8_000));
	if (problem !== undefined) parts.push(problem);
	return parts.join("\n");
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
			return (await nestedTool(name, args, request.requestId, calls, api, context)).structuredOutput ?? "";
		}
		case "llm":
			return (
				(await nestedTool("llm", request.params as JsonObject, request.requestId, calls, api, context))
					.structuredOutput ?? ""
			);
		case "ctx":
			return request.params.what === "input"
				? latestInput(api, context)
				: recentEntries(api, request.params.limit, context);
		case "agents": {
			const { action } = request.params;
			const args = request.params.args as JsonObject;
			const [name, params] = AGENT_TOOLS[action](args);
			return (await nestedTool(name, params, request.requestId, calls, api, context)).structuredOutput ?? "";
		}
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

/**
 * A cell's view of the session's jobs: where its commands run, the ids of those it left running, and its `bash()` calls
 * so far, which `publish` puts in the cell's running details for the transcript.
 */
type CellJobs = {
	readonly runner: JobRunner;
	readonly cwd: string;
	readonly started: string[];
	readonly live: LiveBashCall[];
	readonly publish: () => Promise<void>;
};

/**
 * `bash()` and its jobs. A command runs as a job; when it ends within `yield_after` seconds the cell gets its result as
 * Durable's `bash` tool gives it, and otherwise a job that runs on in the background. `request` is the kernel's, wire
 * input.
 */
async function answerJob(
	request: JobRequest,
	jobs: CellJobs,
	loki: LokiCell,
	calls: CallLog,
	conversationId: ConversationId,
	context: Context,
): Promise<unknown> {
	const { runner } = jobs;
	const signal = context.abortSignal;
	switch (request.action) {
		case "start": {
			if (typeof request.command !== "string" || request.command.trim() === "")
				throw new Error("bash needs a command");
			const timeout = seconds(request.timeout, "timeout");
			const args: JsonObject = { command: request.command, ...(timeout === undefined ? {} : { timeout }) };
			await checkWrites("bash", args, loki, calls);
			const shown = calls.preview(args);
			const startedAt = Date.now();
			const slot = jobs.live.push({ args: shown, position: calls.size, startedAt }) - 1;
			await jobs.publish();
			const started = runner.start(conversationId, request.command, jobs.cwd, timeout);
			const waited = await runner.wait(started.id, seconds(request.yield_after, "yield_after"), signal);
			let record = waited.record;
			if (waited.kind === "running") {
				// Detaching returns a job that ended meanwhile as ended, so its result is the cell's, not lost between the two.
				record = signal?.aborted === true ? await runner.cancel(started.id) : await runner.detach(started.id);
			}
			const { state } = record;
			const ended = {
				isError: state.kind === "done" ? state.result.exitCode !== 0 : state.kind !== "running",
				durationMs: Date.now() - startedAt,
			};
			calls.record("bash", shown, ended);
			jobs.live[slot] = { ...jobs.live[slot]!, ended };
			if (signal?.aborted !== true) await jobs.publish();
			if (state.kind !== "running") return endedJob(record);
			jobs.started.push(record.id);
			return { kind: "running", job: jobSummary(record), output: runner.outputSoFar(record.id) };
		}
		case "wait": {
			const waited = await runner.wait(request.id, seconds(request.wait, "wait"), signal);
			if (waited.kind === "ended") return endedJob(waited.record);
			return { kind: "running", job: jobSummary(waited.record), output: runner.outputSoFar(request.id) };
		}
		case "get":
			return jobSummary(runner.get(request.id));
		case "cancel":
			return jobSummary(await runner.cancel(request.id));
		case "list":
			return runner.list(conversationId).map(jobSummary);
	}
}

/** A number of seconds from the kernel, or undefined for none. */
function seconds(value: number | null, name: string): number | undefined {
	if (value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`${name} must be a number of seconds, not ${JSON.stringify(value)}`);
	}
	return value;
}

/** An ended job as `bash()` returns it: its result, or the error a failed or cancelled command raises in the cell. */
function endedJob(record: JobRecord): unknown {
	const { state } = record;
	switch (state.kind) {
		case "done":
			return { kind: "ended", result: state.result };
		case "failed":
			throw new Error(state.message);
		case "cancelled":
			throw new Error(`job ${record.id} was cancelled`);
		case "lost":
			throw new Error(`job ${record.id} was lost: makora stopped while it ran`);
		case "running":
			throw new Error(`job ${record.id} is still running`);
	}
}

/** What a cell sees of a job: its id, command and state. */
function jobSummary(record: JobRecord): JsonObject {
	const { state } = record;
	return {
		id: record.id,
		command: record.command,
		status: state.kind,
		...(state.kind === "done" ? { exitCode: state.result.exitCode } : {}),
	};
}

/** Raise Loki's refusal of nested call `name` in the cell, recorded as a failed call that never ran. */
async function checkWrites(name: string, args: JsonObject, loki: LokiCell, calls: CallLog): Promise<void> {
	const verdict = await loki.check(name, args);
	if (verdict.kind === "run") return;
	calls.add(name, args, { isError: true });
	throw new Error(verdict.message);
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

/** How a recorded call ended. */
type CallResult = { readonly isError: boolean; readonly durationMs?: number };

/** The nested calls of one cell, for its result's details, with their arguments masked and cut to previews. */
class CallLog {
	readonly #masker: SecretMasker;
	readonly #calls: NestedCall[] = [];
	#more = 0;

	constructor(masker: SecretMasker) {
		this.#masker = masker;
	}

	/** How many calls the cell has recorded, listed or not. */
	get size(): number {
		return this.#calls.length + this.#more;
	}

	/** `args` as a recorded call keeps them: masked and cut to previews. */
	preview(args: JsonObject): JsonObject {
		return preview(this.#masker.maskJson(args));
	}

	add(name: string, args: JsonObject, result: CallResult): void {
		this.record(name, this.preview(args), result);
	}

	/** Record a call whose arguments are already a `preview`, so they are masked and counted once. */
	record(name: string, preview: JsonObject, result: CallResult): void {
		if (this.#calls.length >= MAX_RECORDED_CALLS) {
			this.#more++;
			return;
		}
		this.#calls.push({
			name,
			args: preview,
			isError: result.isError,
			...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
		});
	}

	details(): Pick<PythonDetails, "calls" | "moreCalls"> {
		if (this.#calls.length === 0) return {};
		return this.#more === 0 ? { calls: this.#calls } : { calls: this.#calls, moreCalls: this.#more };
	}
}

const PREVIEW_CHARS = 200;

function preview(args: JsonObject): JsonObject {
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => [
			key,
			typeof value === "string" && value.length > PREVIEW_CHARS ? `${value.slice(0, PREVIEW_CHARS)}…` : value,
		]),
	);
}

const STREAM_TAIL = 16_000;

/**
 * A cell's output, secrets masked: streamed live through `api.output`, and kept as a bounded tail for the model with
 * its images.
 */
class CellOutput {
	readonly #api: ToolExecutionApi<PythonDetails>;
	readonly #masker: SecretMasker;
	readonly #images: ImageContent[] = [];
	#notice: string | undefined;
	#text = "";
	#omitted = 0;

	constructor(api: ToolExecutionApi<PythonDetails>, masker: SecretMasker) {
		this.#api = api;
		this.#masker = masker;
	}

	notice(text: string): void {
		this.#notice = this.#masker.mask(text);
		this.#api.output(`${this.#notice}\n`);
	}

	add(text: string): void {
		this.#emit(this.#masker.stream(text));
	}

	#emit(text: string): void {
		if (text === "") return;
		this.#api.output(text);
		this.#text += text;
		if (this.#text.length > STREAM_TAIL * 2) {
			this.#omitted += this.#text.length - STREAM_TAIL;
			this.#text = this.#text.slice(-STREAM_TAIL);
		}
	}

	/**
	 * Attach image `data` (base64) to the result, prepared to `model`'s limits, at most `MAX_IMAGES` per cell; the
	 * output gets a line saying what the model will see, or why it will not.
	 */
	async show(data: string, model: ImageModel, images: ImageProcessor): Promise<void> {
		const shown = !model.vision
			? { kind: "refused" as const, reason: `${model.name} cannot see images` }
			: this.#images.length >= MAX_IMAGES
				? { kind: "refused" as const, reason: `a cell shows at most ${MAX_IMAGES} images` }
				: await prepareImage(Buffer.from(data, "base64"), model.limits, images);
		if (shown.kind === "refused") {
			this.add(`image not shown: ${shown.reason}\n`);
			return;
		}
		this.#images.push(shown.image);
		const from =
			shown.resizedFrom === undefined
				? ""
				: ` (resized from ${shown.resizedFrom.width}×${shown.resizedFrom.height})`;
		this.add(`image · ${describeImage(shown.image)}${from}\n`);
	}

	/** The model's view: the notice, the output tail, `ending` and `notes`; then the images the cell showed. */
	result(ending: string, notes: readonly string[]): ToolResultMessage["content"] {
		this.#emit(this.#masker.flush());
		let stream = this.#text.length > STREAM_TAIL ? this.#text.slice(-STREAM_TAIL) : this.#text;
		const omitted = this.#omitted + (this.#text.length - stream.length);
		if (omitted > 0) stream = `[${omitted} earlier characters of output omitted]\n${stream}`;
		const text = [this.#notice, stream.trimEnd(), ...[ending, ...notes].map((part) => this.#masker.mask(part))]
			.filter((part) => part !== undefined && part !== "")
			.join("\n");
		return [{ type: "text", text: text || "(no output)" }, ...this.#images];
	}
}

function tail(text: string, max: number): string {
	return text.length <= max ? text : `[${text.length - max} characters omitted]${text.slice(-max)}`;
}
