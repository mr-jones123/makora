// What a child's ended run becomes: the state its parent records (its result judged, its kernel and jobs stopped, its
// folder released), or another run with the failures when its checks failed and retries remain.
import type { Draft } from "@earendil-works/chord/delta";
import type { EntryId, TaskId } from "@earendil-works/pi-durable";
import type { GitWrites } from "../git/writes.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { JobRunner } from "../repl/jobs.ts";
import type { TodoProgress } from "../todos.ts";
import type { AgentsState } from "./docs.ts";
import { AGENT_MESSAGE_ENTRY, type AgentMessageData, checksFailedText } from "./prompts.ts";
import type { AgentRecord, AgentState, CheckReport, StopReason } from "./types.ts";
import { type FolderRelease, type finishedResult, releaseAgentWorktree } from "./worktree.ts";

/** How a round ended for the child. */
export type Final =
	| { readonly kind: "done"; readonly answer: EntryId }
	| { readonly kind: "stopped"; readonly reason: StopReason; readonly detail?: string }
	/** A tool (stop, remove) already took the child out of the round and recorded why; only the bookkeeping is left. */
	| { readonly kind: "taken" };

/** What `finishedResult` hands back; memoized, so it is the JSON a task keeps. */
export type Finished = Awaited<ReturnType<typeof finishedResult>>;

/** What settling a run needs from the session. */
export type SettleResources = {
	readonly kernels: KernelManager;
	readonly jobs: JobRunner;
	readonly git: GitWrites;
	readonly notify: (message: string) => void;
};

/**
 * Run the child again instead of reporting it: queued with the failed checks as its next input, its verdict spent, as
 * an input that wakes a finished child would queue it. Its folder comes back before its next cell.
 */
export function retryAfterChecks(
	doc: Draft<AgentsState>,
	child: { readonly name: string; readonly anchor: TaskId },
	check: CheckReport,
	attempt: number,
	round: number,
): void {
	const { name } = child;
	const { verdict: _spent, ...own } = doc.runtime[name]!;
	const record = doc.agents[name]!;
	const text = checksFailedText(check, attempt, (record.retry ?? 0) + 1);
	const data: AgentMessageData = { from: "makora", relationship: "parent", text };
	doc.agents[name] = { ...record, state: { kind: "queued" } };
	doc.runtime[name] = {
		...own,
		round: round + 1,
		attempt: attempt + 1,
		held: {
			content: text,
			entry: { kind: AGENT_MESSAGE_ENTRY, data },
			requestId: `agent-retry:${child.anchor}:${round}`,
		},
	};
}

/** The state a run settles with, saying which run it was when the host had retried it. */
export function withAttempts(state: AgentState, attempt: number): AgentState {
	if (attempt === 1) return state;
	if (state.kind === "stopped") return { ...state, attempts: attempt };
	if (state.kind !== "done" || state.result.check === undefined) return state;
	return { ...state, result: { ...state.result, check: { ...state.result.check, attempts: attempt } } };
}

/** The state a run settles with, a done one carrying the child's todo list as it ended. */
export function withTodos(state: AgentState, todos: TodoProgress | undefined): AgentState {
	if (todos === undefined || state.kind !== "done") return state;
	return { ...state, result: { ...state.result, todos } };
}

/**
 * The state `final` records, or undefined when a tool recorded it already, once the child's kernel is stopped, a write
 * child's work is committed to its branch (a stopped one's too, so removing it later loses nothing), and its worktree
 * folder is deleted, the branch kept: finished children's checkouts held gigabytes nobody went back to, and an input
 * that wakes the child adds the folder again. A failure before the deletion stops the child with the error instead.
 */
export async function settledState(
	record: AgentRecord,
	final: Final,
	options: SettleResources,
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
// child into a stopped one would hide a finished result over disk space; the user hears about it and can remove it.
function keptNotice(name: string, folder: FolderRelease, options: SettleResources): void {
	if (folder.kind === "kept")
		options.notify(`${name}: could not delete its worktree ${folder.folder}: ${folder.error}`);
}
