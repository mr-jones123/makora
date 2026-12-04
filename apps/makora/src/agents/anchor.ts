// The anchor: a background task of the parent conversation that owns one child conversation and drives its life. It
// waits for a running slot, prepares the worktree, starts the child's run, parks until the run settles or something
// stops it, records the result, wakes the parent, and then rests until an input wakes the child or it is removed. A
// woken child queues for a slot and gets its time limit again, as for its first run. A failure in git or in the setup
// command stops the child with that error rather than failing the anchor, which would keep its slot and leave the
// parent's waits on the child parked for good. Every step that touches other tasks or conversations is a phase of its
// own: a Durable commit holds at most one table write (one signal or one submission), and each phase commits its
// effect with the next checkpoint, so a crash reruns at most the side effects that converge (git, kernel stops,
// conversation aborts). While the child waits on its own children it gives its slot to the queue and claims it again
// (`wait.ts`); the slot and every claim count against the anchor, which gives back both when the run ends.
import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import {
	defineTask,
	type EntryId,
	type NextTaskState,
	type RunningTask,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { GitWrites } from "../git/writes.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { JobRunner } from "../repl/jobs.ts";
import { messageText } from "../transcript-rows.ts";
import {
	AgentControl,
	type AgentRuntime,
	AgentSlot,
	AgentsDoc,
	type AgentsState,
	AgentWake,
	roundKeys,
	WaitersDoc,
} from "./docs.ts";
import { AgentUnreachable, admitInput, identityOf, ROOT_NAME, spentBudget } from "./family.ts";
import {
	AGENT_MESSAGE_ENTRY,
	AGENT_RESULT_ENTRY,
	type AgentMessageData,
	type AgentResultData,
	agentBrief,
	agentResultText,
	checksFailedText,
	setupNotice,
} from "./prompts.ts";
import { claimSlot, freeSlot } from "./slots.ts";
import type { AgentRecord, AgentState, CheckReport, StopReason } from "./types.ts";
import { isOver, lineUpWake } from "./wait.ts";
import {
	type FolderRelease,
	finishedResult,
	type Preparation,
	prepareAgent,
	releaseAgentWorktree,
	type SetupPolicy,
} from "./worktree.ts";

/** What the anchor needs from the session. */
export type AnchorOptions = {
	readonly kernels: KernelManager;
	/** The session's background jobs: a stopped child's are stopped with it. */
	readonly jobs: JobRunner;
	/** The session's git writes, one at a time per repository. */
	readonly git: GitWrites;
	/** Children running at once in the session, read at each use. */
	readonly maxRunning: () => number;
	readonly setup: SetupPolicy;
	/** The user's settings file, where a notice says setup approvals go. */
	readonly settingsFile: string;
	/** Tell the user something about the session. */
	readonly notify: (message: string) => void;
};

/** The anchor's input: the child's name among its parent's children. */
export type AnchorInput = { readonly name: string };

/** How a round ended for the child. */
type Final =
	| { readonly kind: "done"; readonly answer: EntryId }
	| { readonly kind: "stopped"; readonly reason: StopReason; readonly detail?: string }
	/** A tool (stop, remove) already took the child out of the round and recorded why; only the bookkeeping is left. */
	| { readonly kind: "taken" };

type AnchorState =
	/** Takes a running slot or queues for one: for the first run, and for each run an input wakes. */
	| { readonly phase: "queue" }
	/** Woken while queued under round `round`: by its slot, or by a stop or remove. */
	| { readonly phase: "dequeued"; readonly round: number }
	| { readonly phase: "prepare" }
	/** Writes how preparing went into the child's transcript; a failure stops the child. */
	| { readonly phase: "notice"; readonly prepared: Noted }
	/** Tells the parent's transcript that the child's setup command was not approved. */
	| { readonly phase: "tell"; readonly prepared: Skipped }
	| { readonly phase: "start" }
	/** Woken from round `round`'s sleep. */
	| { readonly phase: "woke"; readonly round: number }
	| { readonly phase: "settle"; readonly round: number; readonly final: Final }
	/** Wakes the parent's waits on this child, one per commit. */
	| { readonly phase: "notify"; readonly round: number; readonly notified: boolean }
	/** Tells a parent that was not waiting. */
	| { readonly phase: "report"; readonly round: number }
	/** Gives back the running slot, if the anchor holds one, and any claim on one, then rests or ends. */
	| { readonly phase: "release" };

/** A preparation the child's transcript hears about. */
type Noted = Exclude<Preparation, { readonly kind: "ready" }>;
type Skipped = Extract<Preparation, { readonly kind: "skipped" }>;

/** What `finishedResult` hands back; memoized, so it is the JSON a task keeps. */
type Finished = Awaited<ReturnType<typeof finishedResult>>;

const NEVER_ABORTED = new AbortController().signal;

type Runtime = TaskRuntime<AnchorInput, AnchorState, null, object>;
type Next = NextTaskState<AnchorState, null>;

/** The anchor task over the session's kernels and slot limit. */
export function createAnchor(options: AnchorOptions) {
	return defineTask<AnchorInput, AnchorState, null>({
		name: "makora.agent-anchor",
		version: 1,
		initial: () => ({ phase: "queue" }),
		phases: {
			queue: (task, runtime, context) => queue(task, runtime, options, context),
			dequeued: (task, runtime, context) => dequeued(task, runtime, task.state.checkpoint.round, context),
			prepare: (task, runtime, context) => prepare(task, runtime, options, context),
			notice: (task, runtime, context) => notice(task, runtime, task.state.checkpoint.prepared, options, context),
			tell: (task, runtime, context) => tell(task, runtime, task.state.checkpoint.prepared, options, context),
			start: (task, runtime, context) => start(task, runtime, context),
			woke: (task, runtime, context) => woke(task, runtime, task.state.checkpoint.round, context),
			settle: (task, runtime, context) => settle(task, runtime, task.state.checkpoint, options, context),
			notify: (task, runtime, context) => notify(task, runtime, task.state.checkpoint, context),
			report: (task, runtime, context) => report(task, runtime, task.state.checkpoint.round, context),
			release: (task, runtime, context) => release(task, runtime, context),
		},
		// Stopping everything (`abort({ background: true })`) ends the anchor; its slot goes to the next in line.
		abort: (task, runtime, context) =>
			runtime.commit(async (tx) => {
				await freeSlot(tx, task.id);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}

/** The anchor task definition. */
export type AnchorTask = ReturnType<typeof createAnchor>;

type Task = RunningTask<AnchorInput, AnchorState, null>;

function running(checkpoint: AnchorState): Next {
	return { status: "running", checkpoint };
}

async function queue(task: Task, runtime: Runtime, options: AnchorOptions, context: Context): Promise<void> {
	await runtime.commit(async (tx) => {
		const own = (await tx.doc(AgentsDoc, runtime.conversationId)).runtime[task.input.name]!;
		const keys = roundKeys(own.round);
		const claim = { anchor: task.id, task: task.id, key: keys.slot };
		if (await claimSlot(tx, claim, "queued", options.maxRunning())) return running(runPhase(own));
		return {
			status: "sleeping",
			signals: [AgentSlot.key(keys.slot), AgentControl.key(keys.control)],
			checkpoint: { phase: "dequeued", round: own.round },
		};
	}, context);
}

async function dequeued(task: Task, runtime: Runtime, round: number, context: Context): Promise<void> {
	const control = await runtime.readSignal(AgentControl, roundKeys(round).control, context);
	await runtime.commit(async (tx) => {
		// With a stop, `release` leaves the queue, and gives back the slot if it came too.
		if (control !== undefined) return running({ phase: "release" });
		// The slot woke it: the anchor that released the slot already moved this one into `running`.
		return running(runPhase((await tx.doc(AgentsDoc, runtime.conversationId)).runtime[task.input.name]!));
	}, context);
}

/** Where a run goes once it has a slot: a first run prepares the worktree; a woken one starts with the input it holds. */
function runPhase(own: AgentRuntime): AnchorState {
	return own.held === undefined ? { phase: "prepare" } : { phase: "start" };
}

async function prepare(task: Task, runtime: Runtime, options: AnchorOptions, context: Context): Promise<void> {
	const record = await recordOf(task, runtime, context);
	// Stopped or removed while it waited for a slot: give the slot back.
	if (record.state.kind !== "queued") {
		await runtime.commit(() => running({ phase: "release" }), context);
		return;
	}
	// Memoized, so a crash after the setup command ran does not run it again.
	const prepared =
		(await runtime.memo<Preparation>("prepared", context)) ??
		(await runtime.memo("prepared", await prepareWatched(task, runtime, record, options, context), context));
	await runtime.commit(
		() => running(prepared.kind === "ready" ? { phase: "start" } : { phase: "notice", prepared }),
		context,
	);
}

/** Prepare `record`'s worktree, killing its setup command once the child is stopped or removed meanwhile. */
async function prepareWatched(
	task: Task,
	runtime: Runtime,
	record: AgentRecord,
	options: AnchorOptions,
	context: Context,
): Promise<Preparation> {
	const stop = new AbortController();
	const check = (doc: Readonly<AgentsState>): void => {
		if (doc.agents[task.input.name]?.state.kind !== "queued") stop.abort();
	};
	const watch = await runtime.watchDoc(AgentsDoc, runtime.conversationId, context);
	if (watch !== undefined) {
		check(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") check(call.value);
		});
	}
	const closing = context.abortSignal;
	try {
		const prepared = await prepareAgent(
			record.worktree,
			options.setup,
			options.git,
			closing === undefined ? stop.signal : AbortSignal.any([stop.signal, closing]),
		);
		// Cut off by the session closing, not by a stop: prepare again when the session resumes.
		closing?.throwIfAborted();
		return prepared;
	} finally {
		await watch?.stop();
	}
}

async function notice(
	task: Task,
	runtime: Runtime,
	prepared: Noted,
	options: AnchorOptions,
	context: Context,
): Promise<void> {
	const record = await recordOf(task, runtime, context);
	const child = (await runtime.conversation(record.conversationId, context))!;
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AgentsDoc, runtime.conversationId);
		// Stopped or removed while it was prepared: its record says so already, and a removed child stays removed.
		if (doc.agents[task.input.name]!.state.kind !== "queued") return running({ phase: "release" });
		await child.submit(tx, {
			type: "write",
			entry: { kind: "makora.notice", data: { text: setupNotice(prepared, options.settingsFile) } },
			requestId: `agent-setup:${task.id}`,
		});
		switch (prepared.kind) {
			case "ran":
				return running({ phase: "start" });
			case "skipped":
				return running({ phase: "tell", prepared });
			case "failed": {
				// The child never ran: it is stopped here, and the round its first run would have had is spent.
				const failed: AgentState = { kind: "stopped", reason: "error", detail: prepared.detail, at: runtime.now() };
				setState(doc, task.input.name, failed, 1);
				return running({ phase: "notify", round: 0, notified: false });
			}
		}
	}, context);
}

async function tell(
	task: Task,
	runtime: Runtime,
	prepared: Skipped,
	options: AnchorOptions,
	context: Context,
): Promise<void> {
	const parent = (await runtime.conversation(runtime.conversationId, context))!;
	const text = `${task.input.name}: ${setupNotice(prepared, options.settingsFile)}`;
	await runtime.commit(async (tx) => {
		await parent.submit(tx, {
			type: "write",
			entry: { kind: "makora.notice", data: { text } },
			requestId: `agent-setup-skipped:${task.id}`,
		});
		return running({ phase: "start" });
	}, context);
}

async function start(task: Task, runtime: Runtime, context: Context): Promise<void> {
	const record = await recordOf(task, runtime, context);
	const child = (await runtime.conversation(record.conversationId, context))!;
	const parentName = (await identityOf(runtime, runtime.conversationId, context))?.name ?? ROOT_NAME;
	const prepared = await runtime.memo<Preparation>("prepared", context);
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AgentsDoc, runtime.conversationId);
		const current = doc.agents[task.input.name]!;
		if (current.state.kind !== "queued") return running({ phase: "release" });
		const { anchor, round: previous, held, attempt } = doc.runtime[current.name]!;
		const round = previous + 1;
		const keys = roundKeys(round);
		const notify = { taskId: task.id, key: keys.settled };
		if (held === undefined) {
			const siblings = Object.values(doc.agents)
				.filter((each) => each.name !== current.name && each.state.kind !== "removed")
				.map((each) => each.name);
			const brief = agentBrief(current, parentName, siblings, prepared);
			await child.submit(tx, { type: "input", content: brief, requestId: `agent-task:${task.id}`, notify });
		} else {
			await child.submit(tx, { type: "input", ...held, whenBusy: "followUp", notify });
		}
		doc.agents[current.name] = { ...current, state: { kind: "running" } };
		// A run the host retried after failed checks keeps its count until the child reports.
		doc.runtime[current.name] = { anchor, round, ...(attempt === undefined ? {} : { attempt }) };
		// Every run, first or woken, gets the whole of `minutes`; the spend in `usd` counts across runs.
		const minutes = current.budget.minutes;
		return {
			status: "sleeping",
			signals: [SubmissionSettled.key(keys.settled), AgentControl.key(keys.control)],
			...(minutes === undefined ? {} : { until: runtime.now() + minutes * 60_000 }),
			checkpoint: { phase: "woke", round },
		};
	}, context);
}

async function woke(task: Task, runtime: Runtime, round: number, context: Context): Promise<void> {
	const keys = roundKeys(round);
	const control = await runtime.readSignal(AgentControl, keys.control, context);
	if (control !== undefined && "value" in control && control.value.kind === "wake") {
		await queueWoken(task, runtime, round, context);
		return;
	}
	const settled = await runtime.readSignal(SubmissionSettled, keys.settled, context);
	const doc = (await runtime.snapshot(AgentsDoc, runtime.conversationId, context))!;
	const record = doc.agents[task.input.name]!;
	let final: Final;
	if (doc.runtime[task.input.name]!.round !== round || record.state.kind !== "running") {
		final = { kind: "taken" };
	} else if (control !== undefined && "value" in control && control.value.kind === "stop") {
		final = { kind: "stopped", reason: control.value.reason, detail: control.value.detail };
	} else if (settled !== undefined && "value" in settled) {
		final = finalOf(settled.value);
	} else {
		const minutes = record.budget.minutes ?? 0;
		final = { kind: "stopped", reason: "time", detail: `${minutes} minute${minutes === 1 ? "" : "s"} passed` };
	}
	if (final.kind === "stopped") await (await runtime.conversation(record.conversationId, context))?.abort(context);
	await runtime.commit(() => running({ phase: "settle", round, final }), context);
}

/**
 * An input woke the resting child under `round`: queue it for a running slot under the next round, so a stop while it
 * waits signals a key of its own. A child stopped or removed since the wake has nothing to run.
 */
async function queueWoken(task: Task, runtime: Runtime, round: number, context: Context): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AgentsDoc, runtime.conversationId);
		const own = doc.runtime[task.input.name]!;
		if (doc.agents[task.input.name]!.state.kind !== "queued" || own.round !== round) {
			return running({ phase: "release" });
		}
		doc.runtime[task.input.name] = { ...own, round: round + 1 };
		return running({ phase: "queue" });
	}, context);
}

function finalOf(settled: SettledSubmissionRecord): Final {
	if (settled.status === "done" && settled.type === "input") return { kind: "done", answer: settled.answer };
	const reason = settled.status === "unanswered" ? settled.reason : "unanswered";
	if (reason === "aborted") return { kind: "stopped", reason: "user", detail: "aborted" };
	return { kind: "stopped", reason: "error", detail: reason };
}

async function settle(
	task: Task,
	runtime: Runtime,
	checkpoint: { readonly round: number; readonly final: Final },
	options: AnchorOptions,
	context: Context,
): Promise<void> {
	const { round, final } = checkpoint;
	const doc = (await runtime.snapshot(AgentsDoc, runtime.conversationId, context))!;
	const record = doc.agents[task.input.name]!;
	const summary = final.kind === "done" ? await answerText(runtime, final.answer, context) : "";
	const judgement = { verdict: doc.runtime[task.input.name]!.verdict, signal: context.abortSignal ?? NEVER_ABORTED };
	// The checks may run long and the folder is deleted after them: a crash in between must not run them twice.
	const finished = async (): Promise<Finished> => {
		const key = `finished-${round}`;
		const done = await runtime.memo<Finished>(key, context);
		return done ?? runtime.memo(key, await finishedResult(record, summary, options.git, judgement), context);
	};
	const state = await settledState(record, final, options, runtime.now(), finished);
	// Cut off by the session closing: settle again when it resumes, not with an error recorded.
	context.abortSignal?.throwIfAborted();
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AgentsDoc, runtime.conversationId);
		const name = task.input.name;
		// Whoever moves the child out of `running` advances its round in the same commit.
		if (state !== undefined && doc.runtime[name]!.round === round && doc.agents[name]!.state.kind === "running") {
			const attempt = doc.runtime[name]!.attempt ?? 1;
			let settled = state;
			const check = state.kind === "done" ? state.result.check : undefined;
			if (state.kind === "done" && check?.outcome === "checks_failed" && attempt <= (record.retry ?? 0)) {
				const spent = await spentBudget(tx, record);
				if (spent === undefined) {
					retryAfterChecks(doc, task, check, attempt, round);
					// The anchor keeps its running slot, so the queue hands it straight to `start` with the failures.
					return running({ phase: "queue" });
				}
				settled = {
					...state,
					result: { ...state.result, check: { ...check, reason: `not retried: it ${spent}` } },
				};
			}
			setState(doc, name, withAttempts(settled, attempt), round + 1);
		}
		return running({ phase: "notify", round, notified: false });
	}, context);
}

/**
 * Run the child again instead of reporting it: queued with the failed checks as its next input, its verdict spent, as
 * an input that wakes a finished child would queue it. Its folder comes back before its next cell.
 */
function retryAfterChecks(
	doc: Draft<AgentsState>,
	task: Task,
	check: CheckReport,
	attempt: number,
	round: number,
): void {
	const name = task.input.name;
	const { verdict: _spent, ...own } = doc.runtime[name]!;
	const record = doc.agents[name]!;
	const text = checksFailedText(check, attempt, (record.retry ?? 0) + 1);
	const data: AgentMessageData = { from: "makora", relationship: "parent", text };
	doc.agents[name] = { ...record, state: { kind: "queued" } };
	doc.runtime[name] = {
		...own,
		round: round + 1,
		attempt: attempt + 1,
		held: { content: text, entry: { kind: AGENT_MESSAGE_ENTRY, data }, requestId: `agent-retry:${task.id}:${round}` },
	};
}

/** The state a run settles with, saying which run it was when the host had retried it. */
function withAttempts(state: AgentState, attempt: number): AgentState {
	if (attempt === 1) return state;
	if (state.kind === "stopped") return { ...state, attempts: attempt };
	if (state.kind !== "done" || state.result.check === undefined) return state;
	return { ...state, result: { ...state.result, check: { ...state.result.check, attempts: attempt } } };
}

/**
 * The state `final` records, or undefined when a tool recorded it already, once the child's kernel is stopped, a write
 * child's work is committed to its branch (a stopped one's too, so removing it later loses nothing), and its worktree
 * folder is deleted, the branch kept: finished children's checkouts held gigabytes nobody went back to, and an input
 * that wakes the child adds the folder again. A failure before the deletion stops the child with the error instead.
 */
async function settledState(
	record: AgentRecord,
	final: Final,
	options: AnchorOptions,
	now: number,
	finished: () => Promise<Finished>,
): Promise<AgentState | undefined> {
	try {
		// The child's kernel holds no state worth keeping: a later message restores it from its last snapshot.
		await options.kernels.stop(record.conversationId);
		// A finished child's jobs run on and wake it with their results; a stopped or removed one's stop with it.
		if (final.kind !== "done") await options.jobs.stopFor(record.conversationId);
		switch (final.kind) {
			case "taken":
				// A removed child's folder goes with its removal; a stopped one is settled here. One woken since runs again
				// in its folder.
				if (record.state.kind === "stopped") {
					const title = `${record.name}: unfinished work (stopped: ${record.state.reason})`;
					keptNotice(record.name, await releaseAgentWorktree(record, title, "", options.git), options);
				}
				return undefined;
			case "done": {
				const { result, folder } = await finished();
				keptNotice(record.name, folder, options);
				return { kind: "done", result, at: now };
			}
			case "stopped": {
				const title = `${record.name}: unfinished work (stopped: ${final.reason})`;
				keptNotice(
					record.name,
					await releaseAgentWorktree(record, title, final.detail ?? "", options.git),
					options,
				);
				return {
					kind: "stopped",
					reason: final.reason,
					...(final.detail === undefined ? {} : { detail: final.detail }),
					at: now,
				};
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "stopped", reason: "error", detail: `could not record its result: ${message}`, at: now };
	}
}

// A folder that could not be deleted leaves the result as it is: the work is on the branch already, and turning a done
// child into a stopped one would hide a finished result over disk space. The user hears about it; `remove` or
// `makora rm` deletes the folder later.
function keptNotice(name: string, folder: FolderRelease, options: AnchorOptions): void {
	if (folder.kind === "kept")
		options.notify(`${name}: could not delete its worktree ${folder.folder}: ${folder.error}`);
}

// The answer entry belongs to the child, which the anchor's own entry reads cannot see; a commit can read any entry.
async function answerText(runtime: Runtime, answer: EntryId, context: Context): Promise<string> {
	let text = "";
	await runtime.commit(async (tx) => {
		const message = (await tx.entry(answer))?.model?.[0];
		text = message === undefined ? "" : messageText(message);
		return undefined;
	}, context);
	return text;
}

async function notify(
	task: Task,
	runtime: Runtime,
	checkpoint: { readonly round: number; readonly notified: boolean },
	context: Context,
): Promise<void> {
	const { round, notified } = checkpoint;
	const name = task.input.name;
	// A parent that is a child itself needs a running slot to go on once its wait is over.
	const parentSelf = await identityOf(runtime, runtime.conversationId, context);
	await runtime.commit(async (tx) => {
		const waiters = await tx.doc(WaitersDoc, runtime.conversationId);
		const target = Object.values(waiters.waiters).find((waiter) => !waiter.fired && waiter.names.includes(name));
		if (target === undefined) {
			return running(notified ? { phase: "release" } : { phase: "report", round });
		}
		// Lined up before this anchor's `release`, the parent gets the slot it frees.
		if (isOver(target, (await tx.doc(AgentsDoc, runtime.conversationId)).agents)) {
			await lineUpWake(tx, target, parentSelf);
		}
		const result = await tx.signal(target.task, AgentWake, target.key, { kind: "finished", name });
		// A wait that ended meanwhile is forgotten; it was not told.
		if (result === "delivered" || result === "duplicate") {
			waiters.waiters[String(target.task)] = { ...target, fired: true };
			return running({ phase: "notify", round, notified: true });
		}
		delete waiters.waiters[String(target.task)];
		return running({ phase: "notify", round, notified });
	}, context);
}

async function report(task: Task, runtime: Runtime, round: number, context: Context): Promise<void> {
	const parent = (await runtime.conversation(runtime.conversationId, context))!;
	// The parent may itself be a child, which a result reaches as it would a message.
	const parentSelf = await identityOf(runtime, runtime.conversationId, context);
	const name = task.input.name;
	await runtime.commit(async (tx) => {
		const record = (await tx.doc(AgentsDoc, runtime.conversationId)).agents[name]!;
		if (record.state.kind === "removed") return running({ phase: "release" });
		const data: AgentResultData = { name, state: record.state };
		try {
			await admitInput(
				tx,
				{ handle: parent, self: parentSelf },
				{
					content: agentResultText(name, record.state),
					entry: { kind: AGENT_RESULT_ENTRY, data },
					requestId: `agent-result:${task.id}:${round}`,
					from: "child",
				},
				"followUp",
			);
		} catch (error) {
			// A parent that is finishing or gone keeps the result in its record, where `collect` and `agents.get` read it.
			if (!(error instanceof AgentUnreachable)) throw error;
		}
		return running({ phase: "release" });
	}, context);
}

async function release(task: Task, runtime: Runtime, context: Context): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(AgentsDoc, runtime.conversationId);
		await freeSlot(tx, task.id);
		return rest(doc, task.input.name);
	}, context);
}

/** After a run: sleep until an input wakes the child or a removal ends it; end at once when it is removed. */
function rest(doc: Readonly<AgentsState>, name: string): Next {
	if (doc.agents[name]!.state.kind === "removed") {
		return { status: "terminal", outcome: { status: "completed", result: null } };
	}
	const round = doc.runtime[name]!.round;
	return {
		status: "sleeping",
		signals: [AgentControl.key(roundKeys(round).control)],
		checkpoint: { phase: "woke", round },
	};
}

// The verdict of the run that ended is in the result by now, or unused for a child that did not finish; the retry count
// starts again for the next run an input wakes.
function setState(doc: Draft<AgentsState>, name: string, state: AgentState, round: number): void {
	const { verdict: _spent, attempt: _counted, ...own } = doc.runtime[name]!;
	doc.agents[name] = { ...doc.agents[name]!, state };
	doc.runtime[name] = { ...own, round };
}

async function recordOf(task: Task, runtime: Runtime, context: Context): Promise<AgentRecord> {
	const doc = await runtime.snapshot(AgentsDoc, runtime.conversationId, context);
	return doc!.agents[task.input.name]!;
}
