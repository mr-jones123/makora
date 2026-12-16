// The `python` tool: runs one cell in the conversation's kernel and returns its result, or, for a cell still running
// after its detach delay, returns at once and leaves the cell to the session's CellHost (`cells.ts`).
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineDoc,
	defineTool,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { describeExit, type Kernel, type KernelOutcome } from "../kernel/kernel.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { ExecuteResult } from "../kernel/protocol.ts";
import type { Pointers } from "../memory/pointers.ts";
import { CallLog } from "./call-log.ts";
import { finishCell, snapshotNow } from "./cell-end.ts";
import { CellOutput } from "./cell-output.ts";
import { CellRun } from "./cell-run.ts";
import { endDetached, openSideKernel, type ToolState } from "./cell-side.ts";
import type { CellHost, CellRecord } from "./cells.ts";
import { answerDetached, type DetachedCell } from "./detached-calls.ts";
import type { CellKernel, CellSnapshot, PythonDetails } from "./details.ts";
import { changedFiles } from "./git-tree.ts";
import { findRestorePoint, type RestorePoint } from "./history.ts";
import { answerHost } from "./host-calls.ts";
import { type CellJobs, startedJobs } from "./job-calls.ts";
import type { JobRunner } from "./jobs.ts";
import { LokiSession } from "./loki.ts";
import { PlanGuard, PlanModeDoc, planDir } from "./plan-mode.ts";
import { SecretMasker } from "./secrets.ts";
import { type CellRoute, SideKernels } from "./side-kernel.ts";
import type { UserSteers } from "./steers.ts";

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
	/** The session's ID: its plans folder is `<home>/plans/<sessionId>`, where plan mode lets a cell write. */
	readonly sessionId: string;
	/** The makora home, which holds the sessions' plans folders. */
	readonly home: string;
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
	/** Whether Loki checks the cells' writes, read at each cell. */
	readonly lokiEnabled: () => boolean;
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
	const state: ToolState = {
		// The snapshot each conversation's kernel last saved or restored, the base its next snapshot compares against.
		latest: new Map(),
		sideLatest: new Map(),
		loki: new LokiSession(options.lokiEnabled),
		sides: new SideKernels(
			options.kernels,
			() => options.snapshots.kind === "session" && options.snapshots.enabled(),
		),
	};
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
				state,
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
	state: ToolState,
	api: ToolExecutionApi<PythonDetails>,
	context: Context,
): Promise<ToolExecutionResult<PythonDetails>> {
	const route = await state.sides.route(api.conversationId);
	if (route.kind === "busy") return busyResult(route.cell);
	try {
		return await runRoutedCell(code, limits, route, options, state, api, context);
	} finally {
		if (route.kind === "side") route.release();
	}
}

async function runRoutedCell(
	code: string,
	limits: CellLimits,
	route: Exclude<CellRoute, { kind: "busy" }>,
	options: PythonToolOptions,
	state: ToolState,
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
	// The side kernel keeps its own last snapshot: its pickles are only comparable with its own.
	const latest = route.kind === "side" ? state.sideLatest : state.latest;
	const kernel = await openKernel(route, cwd, options, state, api, context, output);
	const base: CellKernel = { cell, python: kernel.python, dill: kernel.dill, cwd: kernel.cwd };
	await api.details({ kernel: base }, context);
	const calls = new CallLog(masker);
	const guard = await state.loki.open(kernel.cwd);
	const planDoc = await api.snapshot(PlanModeDoc, api.conversationId, context);
	const plan = new PlanGuard({
		on: planDoc?.on === true,
		dir: planDir(options.home, options.sessionId),
		cwd: kernel.cwd,
	});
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
		plan,
		jobs,
	};
	const before = state.latest.get(api.conversationId);
	const execution = kernel.execute(
		code,
		limits.timeoutMs,
		{
			stream: (_stream, text) => output.add(text),
			hostRequest: (request) =>
				run.detached
					? answerDetached(request, { ...detached, harness: run.harness() }, run.context)
					: run.attached(request, () =>
							answerHost(request, calls, output, guard, plan, jobs, options.images, api, context),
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
	// A side cell holds its turn to the end: a second detached cell would need a third kernel and a merge of merges.
	const detachAfter = route.kind === "side" ? limits.timeoutMs + 60_000 : limits.detachAfterMs;
	if ((await run.until(execution, detachAfter)) === "ended") {
		const { content, isError, details } = await finish(await execution);
		return { output: content, isError, details };
	}
	output.detach();
	state.sides.occupy(api.conversationId, cell, before);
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
		execution.then((outcome) => endDetached(outcome, cell, kernel, finish, options, state, api.conversationId)),
	);
	return {
		output: [{ type: "text", text: detachedText(cell, limits.detachAfterMs, output.sofar()) }],
		details: { kernel: base, ...calls.details(), ...startedJobs(jobs), detached: true },
	};
}

/**
 * The kernel a routed cell runs in: the conversation's own, restored from the newest snapshot when it was just started,
 * or its side kernel, restored from the snapshot the detached cell started from and snapshotted again right away.
 */
async function openKernel(
	route: Exclude<CellRoute, { kind: "busy" }>,
	cwd: string,
	options: PythonToolOptions,
	state: ToolState,
	api: ToolExecutionApi<PythonDetails>,
	context: Context,
	output: CellOutput,
): Promise<Kernel> {
	if (route.kind === "side") return openSideKernel(route, cwd, options, state, api.conversationId, context, output);
	let { kernel, fresh } = await options.kernels.acquire(api.conversationId, cwd, context);
	if (!fresh) return kernel;
	const prepared = await prepareKernel(kernel, cwd, options, state.latest, api, context).catch(
		async (error: unknown) => {
			// Left running unrestored, the kernel would serve the next cell, whose snapshot would replace the restore
			// point with an empty namespace.
			kernel.kill();
			await kernel.exited;
			throw error;
		},
	);
	kernel = prepared.kernel;
	if (prepared.notice !== undefined) output.notice(prepared.notice);
	// Snapshotted in its own process right away, so a later detach compares the kernel with itself.
	const own = await snapshotNow(kernel, options, state.latest.get(api.conversationId));
	if (own !== undefined) state.latest.set(api.conversationId, own);
	return kernel;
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
