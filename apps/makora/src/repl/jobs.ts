// Background jobs: a `bash()` command still running after its `yield_after` seconds goes on here, outside the cell that
// started it and after that cell ends. A port of Ultron's background jobs, so long work never blocks a turn: the cell
// gets a job, and when the job ends without a cell waiting on it, its conversation gets a `<job_result>` input.
// Commands run through Durable's Node environment, as Durable's `bash` tool runs them (the same shell, timeout and
// spill file), but outside any tool call, so a cell can end while its command runs. Records of background jobs are kept
// in the session's `makora.jobs` document, so after a crash a job a previous process left running is reported lost:
// its command died with that process.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SecretMasker } from "./secrets.ts";

/** A command's output as `bash()` keeps it: its tail, whether earlier output was cut, and the file with all of it. */
export type JobOutput = {
	readonly output: string;
	readonly truncated: boolean;
	readonly fullOutputPath?: string;
};

/** What a command that exited gives `bash()`: its output and its exit code. */
export type JobResult = JobOutput & { readonly exitCode: number };

/** A job's life: running, then ended one of four ways. */
export type JobState =
	| { readonly kind: "running" }
	| { readonly kind: "done"; readonly result: JobResult; readonly at: number }
	/** A timeout or a command that could not start, with the output it had. */
	| { readonly kind: "failed"; readonly message: string; readonly output: JobOutput; readonly at: number }
	| { readonly kind: "cancelled"; readonly output: JobOutput; readonly at: number }
	/** Left running by a process that ended: its command ended with that process. */
	| { readonly kind: "lost"; readonly at: number };

/** One job, as the cell, the transcript and the session's records see it. */
export type JobRecord = {
	readonly id: string;
	readonly conversationId: ConversationId;
	readonly command: string;
	readonly cwd: string;
	readonly startedAt: number;
	readonly state: JobState;
};

/** The ways a job ends in this process. */
type EndedState = Exclude<JobState, { kind: "running" } | { kind: "lost" }>;

/** A job that ended, which is the only kind a conversation is told about. */
export type EndedRecord = JobRecord & { readonly state: Exclude<JobState, { kind: "running" }> };

/** What waiting on a job found. */
export type JobWait = { readonly kind: "ended" | "running"; readonly record: JobRecord };

/**
 * Where a session keeps its job records (`JobsDoc`) and how it tells a conversation. Records reach it masked: they
 * outlive the transcript, where secrets never appear either.
 */
export type JobStore = {
	/** Write `record` to the session's records. */
	save(record: JobRecord): Promise<void>;
	/** In one commit, write `record` and admit `text` into its conversation: a record says how a job ended only once told. */
	tell(record: EndedRecord, text: string): Promise<void>;
	/** The records that say running. */
	running(): Promise<JobRecord[]>;
};

/** `makora.jobs`: the session's background jobs by id, as they last stood. */
export const JobsDoc = defineDoc<{ jobs: Record<string, JobRecord> }>({
	kind: "makora.jobs",
	version: 1,
	scope: "session",
	initial: () => ({ jobs: {} }),
	// Each change rewrites one record; a base now and then keeps replay short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

/** The entry kind of a `<job_result>` input in a transcript. */
export const JOB_RESULT_ENTRY = "makora.job-result";

// As Durable's `bash` tool keeps: the tail the model sees, and the point past which the full output goes to a file.
const MAX_LINES = 2000;
const MAX_CHARS = 50 * 1024;
// The lines of output a `<job_result>` input carries.
const RESULT_LINES = 20;

type LiveJob = {
	record: JobRecord;
	readonly tail: OutputTail;
	readonly cancel: () => void;
	ended: Promise<void>;
	waiters: number;
	/** Kept running past its cell's wait: recorded, listed, and its conversation told when it ends. */
	background: boolean;
	/** Stopped with its conversation's agent or its session: recorded, never told, so it wakes nobody. */
	quiet: boolean;
};

/** The jobs of one session, and the records that outlive its process. */
export class JobRunner {
	readonly #notify: (message: string) => void;
	readonly #jobs = new Map<string, LiveJob>();
	// Ended background jobs to tell their conversations once a store is attached.
	readonly #untold: EndedRecord[] = [];
	readonly #listeners = new Set<() => void>();
	#store: JobStore | undefined;

	/** The jobs of a session; `notify` tells the user what cannot be recorded or delivered. */
	constructor(notify: (message: string) => void) {
		this.#notify = notify;
	}

	/** Call `listener` when a job starts, goes to the background, ends or is cancelled; returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** The background jobs of `conversationId` still running, oldest first. */
	running(conversationId: ConversationId): JobRecord[] {
		return this.list(conversationId).filter((record) => record.state.kind === "running");
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}

	/** Keep records in `store` and tell conversations through it, from before the session's tasks resume. */
	attach(store: JobStore): void {
		this.#store = store;
	}

	/**
	 * Report the jobs a previous process left running, each in the commit that records it as lost, and what ended
	 * before a store was attached. A record of a job this process runs is left alone.
	 */
	async reportLost(): Promise<void> {
		const store = this.#store;
		if (store === undefined) return;
		const left = await store.running().catch((error: unknown) => {
			this.#notify(`Could not read the job records: ${messageOf(error)}`);
			return [];
		});
		for (const record of left) {
			if (!this.#jobs.has(record.id)) await this.#tell({ ...record, state: { kind: "lost", at: Date.now() } });
		}
		for (const record of this.#untold.splice(0)) await this.#tell(record);
	}

	/** Start `command` in `cwd` for `conversationId`; `timeoutS` stops it, as `bash(timeout=...)` does. */
	start(conversationId: ConversationId, command: string, cwd: string, timeoutS: number | undefined): JobRecord {
		const record: JobRecord = {
			id: `job-${randomUUID().slice(0, 8)}`,
			conversationId,
			command,
			cwd,
			startedAt: Date.now(),
			state: { kind: "running" },
		};
		const tail = new OutputTail();
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		const env = new NodeExecutionEnv({ cwd });
		const live: LiveJob = {
			record,
			tail,
			cancel: () => cancel(),
			ended: Promise.resolve(),
			waiters: 0,
			background: false,
			quiet: false,
		};
		live.ended = env
			.exec(
				command,
				{
					cwd,
					...(timeoutS === undefined ? {} : { timeout: timeoutS }),
					onOutput: (text) => tail.add(text),
					spill: { afterBytes: MAX_CHARS, afterLines: MAX_LINES },
				},
				context,
			)
			.then(
				(outcome): EndedState => {
					const at = Date.now();
					if (outcome.ok) {
						const { exitCode, spillPath } = outcome.value;
						return { kind: "done", result: { ...tail.output(spillPath), exitCode }, at };
					}
					const output = tail.output(outcome.error.spillPath);
					if (outcome.error.code === "aborted") return { kind: "cancelled", output, at };
					const message =
						outcome.error.code === "timeout"
							? `Command timed out after ${timeoutS} seconds`
							: outcome.error.message;
					return { kind: "failed", message, output, at };
				},
				// A job nobody waits on must still end: an exec that throws instead of returning its outcome fails it.
				(error: unknown): EndedState => ({
					kind: "failed",
					message: error instanceof Error ? error.message : String(error),
					output: tail.output(undefined),
					at: Date.now(),
				}),
			)
			.then((state) => this.#end(live, state));
		this.#jobs.set(record.id, live);
		this.#changed();
		return record;
	}

	/**
	 * Wait for job `id` to end, at most `seconds` when given and until `signal` aborts; a cell waiting keeps the job's
	 * result for itself.
	 */
	async wait(id: string, seconds: number | undefined, signal: AbortSignal | undefined): Promise<JobWait> {
		const live = this.#live(id);
		if (live.record.state.kind !== "running") return { kind: "ended", record: live.record };
		live.waiters++;
		try {
			const ended = await raceTimeout(live.ended, seconds, signal);
			if (ended) this.#settle(live);
			return { kind: ended ? "ended" : "running", record: live.record };
		} finally {
			live.waiters--;
		}
	}

	/**
	 * Keep job `id` running in the background: its cell stopped waiting, so it is recorded and reported when it ends.
	 * A job that ended meanwhile is returned as it ended, for the cell to take its result.
	 */
	async detach(id: string): Promise<JobRecord> {
		const live = this.#live(id);
		if (live.record.state.kind !== "running") {
			this.#settle(live);
			return live.record;
		}
		live.background = true;
		this.#changed();
		await this.#save(live.record);
		return live.record;
	}

	/** What job `id` has printed so far: the tail its result would keep. */
	outputSoFar(id: string): JobOutput {
		return this.#live(id).tail.output(undefined);
	}

	/** Job `id` as it stands. */
	get(id: string): JobRecord {
		return this.#live(id).record;
	}

	/** Stop job `id` and its processes; returns its record once it has ended. */
	async cancel(id: string): Promise<JobRecord> {
		const live = this.#live(id);
		live.waiters++;
		try {
			live.cancel();
			await live.ended;
		} finally {
			live.waiters--;
		}
		this.#settle(live);
		return live.record;
	}

	/** The background jobs of `conversationId` this process started, oldest first. */
	list(conversationId: ConversationId): JobRecord[] {
		return [...this.#jobs.values()]
			.filter((live) => live.background && live.record.conversationId === conversationId)
			.map((live) => live.record);
	}

	/**
	 * Stop the running jobs of `conversationId` and the processes they started, without telling it: its agent was
	 * stopped or removed, and a job's result would wake it again.
	 */
	async stopFor(conversationId: ConversationId): Promise<void> {
		await this.#stopQuietly((live) => live.record.conversationId === conversationId);
	}

	/** Stop every running job without telling anyone: the session is closing. */
	async close(): Promise<void> {
		await this.#stopQuietly(() => true);
	}

	async #stopQuietly(which: (live: LiveJob) => boolean): Promise<void> {
		const running = [...this.#jobs.values()].filter((live) => live.record.state.kind === "running" && which(live));
		for (const live of running) {
			live.quiet = true;
			live.cancel();
		}
		await Promise.all(running.map((live) => live.ended));
	}

	#live(id: string): LiveJob {
		const live = this.#jobs.get(id);
		if (live === undefined) throw new Error(`no job ${id} in this session`);
		return live;
	}

	// A job its cell waited out has handed over its result: nothing refers to it again, so it is not kept.
	#settle(live: LiveJob): void {
		if (!live.background && live.record.state.kind !== "running") this.#jobs.delete(live.record.id);
	}

	async #end(live: LiveJob, state: EndedState): Promise<void> {
		const ended: EndedRecord = { ...live.record, state };
		live.record = ended;
		this.#changed();
		if (!live.background) return;
		// A cell waiting on the job takes its result; otherwise the conversation hears of it.
		if (live.waiters === 0 && !live.quiet) await this.#tell(ended);
		else await this.#save(ended);
	}

	async #tell(record: EndedRecord): Promise<void> {
		if (this.#store === undefined) {
			this.#untold.push(record);
			return;
		}
		const masked = new SecretMasker().maskJson(record);
		try {
			await this.#store.tell(masked, jobResultText(masked));
		} catch (error) {
			// A conversation removed since cannot be told; the user is, and the record still says how the job ended.
			this.#notify(
				`Job ${record.id} ${record.state.kind}, but its conversation could not be told: ${messageOf(error)}`,
			);
			await this.#save(record);
		}
	}

	async #save(record: JobRecord): Promise<void> {
		await this.#store?.save(new SecretMasker().maskJson(record)).catch((error: unknown) => {
			this.#notify(
				`Job ${record.id} could not be recorded (${messageOf(error)}); a restart will not know how it ended.`,
			);
		});
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Whether `promise` settled within `seconds` (no limit when undefined) and before `signal` aborted. */
async function raceTimeout(
	promise: Promise<void>,
	seconds: number | undefined,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const stop = new Promise<false>((resolve) => {
		if (seconds !== undefined) timer = setTimeout(() => resolve(false), seconds * 1000);
		onAbort = () => resolve(false);
		if (signal?.aborted) resolve(false);
		else signal?.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([promise.then(() => true as const), stop]);
	} finally {
		clearTimeout(timer);
		if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
	}
}

/** The `<job_result>` input a conversation gets when one of its jobs ends with no cell waiting. */
export function jobResultText(record: JobRecord): string {
	const { state } = record;
	const exit = state.kind === "done" ? ` exit="${state.result.exitCode}"` : "";
	const body = jobResultBody(record);
	const lines = [`$ ${record.command}`, ...(body === "" ? [] : [body])];
	return `<job_result id="${record.id}" status="${state.kind}"${exit}>\n${lines.join("\n")}\n</job_result>`;
}

/**
 * What a `<job_result>` says after its command: why a job failed or was lost, its last lines of output, and the file
 * with all of it; empty when there is none of that.
 */
export function jobResultBody(record: JobRecord): string {
	const { state } = record;
	const lines: string[] = [];
	if (state.kind === "failed") lines.push(state.message);
	if (state.kind === "lost") lines.push("makora stopped while the job ran; its command ended with it.");
	const output = state.kind === "done" ? state.result : "output" in state ? state.output : undefined;
	if (output !== undefined) {
		const tail = output.output.trimEnd().split("\n").slice(-RESULT_LINES).join("\n");
		if (tail !== "") lines.push(tail);
		if (output.fullOutputPath !== undefined) lines.push(`Full output: ${output.fullOutputPath}`);
	}
	return lines.join("\n");
}

/** The tail of a job's output, as Durable's `bash` tool keeps it: its last lines within its size limit. */
class OutputTail {
	#text = "";
	#dropped = false;

	add(text: string): void {
		this.#text += text;
		if (this.#text.length > MAX_CHARS * 2) {
			this.#text = this.#text.slice(-MAX_CHARS);
			this.#dropped = true;
		}
	}

	output(fullOutputPath: string | undefined): JobOutput {
		let text = this.#text.length > MAX_CHARS ? this.#text.slice(-MAX_CHARS) : this.#text;
		const lines = text.split("\n");
		if (lines.length > MAX_LINES) text = lines.slice(-MAX_LINES).join("\n");
		const truncated = this.#dropped || text.length < this.#text.length;
		return { output: text, truncated, ...(fullOutputPath === undefined ? {} : { fullOutputPath }) };
	}
}
