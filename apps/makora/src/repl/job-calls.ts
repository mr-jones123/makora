// `bash()` in a cell: each command runs as a job of the session's `JobRunner`, waited on for `yield_after` seconds, and
// a command still running then goes on in the background, its running row and its result in the cell's details.
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import type { JobRequest } from "../kernel/protocol.ts";
import { type CallLog, checkWrites } from "./call-log.ts";
import type { LiveBashCall, PythonDetails } from "./details.ts";
import type { JobRecord, JobRunner } from "./jobs.ts";
import type { LokiCell } from "./loki.ts";

/**
 * A cell's view of the session's jobs: where its commands run, the ids of those it left running, and its `bash()` calls
 * so far, which `publish` puts in the cell's running details for the transcript.
 */
export type CellJobs = {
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
export async function answerJob(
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

/** The jobs a cell left running in the background, for its details. */
export function startedJobs(jobs: CellJobs): Pick<PythonDetails, "jobs"> {
	return jobs.started.length === 0 ? {} : { jobs: jobs.started };
}
