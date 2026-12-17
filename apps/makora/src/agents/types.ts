// The subagent model the runtime keeps in Durable and the dashboard reads: one record per child of a conversation.
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { TodoProgress } from "../todos.ts";

/** `write`: a branch to merge back. `review`: a throwaway checkout of the commit under review. */
export type AgentMode = "write" | "review";

/** Limits a child runs under; both optional, and a child with neither has no limit. */
export type AgentBudget = {
	readonly usd?: number;
	readonly minutes?: number;
};

/** Where a child works. */
export type AgentWorktree =
	| {
			readonly kind: "worktree";
			/** The repository the worktree belongs to: the parent's top level, where git commands for it run. */
			readonly repository: string;
			/** Absolute path of the child's working directory (the worktree plus the parent's subdirectory). */
			readonly cwd: string;
			/** Absolute path of the worktree root. */
			readonly root: string;
			/** The commit the worktree started at. */
			readonly baseCommit: string;
			/** The ref the caller named (`HEAD`, `main`, a sha), as given. */
			readonly baseRef: string;
			/** Write mode only: the branch the child commits to. */
			readonly branch?: string;
	  }
	/** Outside a git repository the child shares the parent's folder. */
	| { readonly kind: "shared"; readonly cwd: string };

/** How a child's own claim about its work ended: `passed`, `failed`, or `partial` for some of it done. */
export type VerdictStatus = "passed" | "failed" | "partial";

/** One item a child cites for its verdict. */
export type Evidence =
	| { readonly kind: "note"; readonly text: string }
	| { readonly kind: "ref"; readonly ref: string; readonly quote?: string }
	| { readonly kind: "command"; readonly command: string; readonly result: string };

/** What a child claims in `finish(...)`: how its work ended, what backs that, and the files it says it changed. */
export type Verdict = {
	readonly status: VerdictStatus;
	readonly summary: string;
	readonly evidence: Evidence[];
	readonly changedFiles: string[];
};

/** A condition the host checks itself when a child ends, given in `spawn(..., checks=[...])`. */
export type AgentCheck =
	| {
			readonly kind: "run";
			readonly command: string;
			readonly expect:
				| { readonly kind: "exit"; readonly code: number }
				| { readonly kind: "stdout_contains"; readonly text: string }
				| { readonly kind: "fail" };
			readonly timeoutSeconds: number;
	  }
	| { readonly kind: "changed_files_within"; readonly globs: string[] }
	| { readonly kind: "no_new_dependencies" }
	| { readonly kind: "files_exist"; readonly paths: string[] };

/** How one check ended, with what shows why: an exit code and output lines, or the offending files. */
export type CheckResult = { readonly check: string; readonly passed: boolean; readonly evidence: string };

/**
 * What the host found when a child ended. `checks_failed` when a host-run check failed (`reason` says why it was not
 * retried, when retries were left); else `unverified` when there is no verdict or nothing to compare it with (`reason`
 * says which), `contradicted` when the verdict claims files the branch does not show (`unobserved`), and `verified`
 * otherwise. `unreported` lists files changed but not claimed.
 */
export type CheckReport = {
	readonly outcome: "verified" | "contradicted" | "unverified" | "checks_failed";
	readonly reason?: string;
	readonly unobserved?: string[];
	readonly unreported?: string[];
	readonly checks?: CheckResult[];
	/** Runs judged, when the host ran the child again after failed checks (`spawn(..., retry=N)`). */
	readonly attempts?: number;
};

/**
 * What the host knows about a finished child beyond its summary: its verdict, what the host checked, and its todo list
 * as it ended, when it had one.
 */
type Judged = { readonly verdict?: Verdict; readonly check?: CheckReport; readonly todos?: TodoProgress };

/** What a finished child hands back. */
export type AgentResult = Judged &
	(
		| { readonly mode: "review"; readonly summary: string }
		| {
				readonly mode: "write";
				readonly summary: string;
				/** The branch head after the child's work was committed. */
				readonly headCommit: string;
				readonly diffStat: { readonly files: number; readonly added: number; readonly removed: number };
		  }
		/** A child that shared the parent's folder (outside git): its changes are already there, nothing to merge. */
		| { readonly mode: "shared"; readonly summary: string }
	);

/** Why a child stopped before finishing. */
export type StopReason = "user" | "cost" | "time" | "error" | "parent";

/** A child's lifecycle. */
export type AgentState =
	| { readonly kind: "queued" }
	| { readonly kind: "running" }
	| { readonly kind: "done"; readonly result: AgentResult; readonly at: number }
	| {
			readonly kind: "stopped";
			readonly reason: StopReason;
			readonly detail?: string;
			/** The run it was stopped in, when the host had run it again after its checks failed (`spawn(..., retry=N)`). */
			readonly attempts?: number;
			readonly at: number;
	  }
	| { readonly kind: "merged"; readonly result: AgentResult; readonly mergeCommit: string; readonly at: number }
	| { readonly kind: "removed"; readonly at: number };

/** One child of a conversation, keyed by its name among its siblings. */
export type AgentRecord = {
	readonly name: string;
	readonly conversationId: ConversationId;
	readonly parentConversationId: ConversationId;
	/** 1 for a child of the root, 2 for a grandchild. */
	readonly depth: number;
	readonly mode: AgentMode;
	readonly task: string;
	readonly model?: ModelRef;
	readonly worktree: AgentWorktree;
	readonly budget: AgentBudget;
	/** Checks the host runs when the child ends. */
	readonly checks?: AgentCheck[];
	/** How many times the host runs the child again when its checks fail, with the failures as its input. */
	readonly retry?: number;
	/** The child's todo list, kept current by its `todos` calls; set once it has a list (`spawn(..., todos=[...])`). */
	readonly todos?: TodoProgress;
	readonly createdAt: number;
	readonly state: AgentState;
};

/** The `makora.agents` document of a conversation: its children, by name. */
export type AgentsDocument = {
	readonly agents: Readonly<Record<string, AgentRecord>>;
};

/** One message between agents, as the dashboard shows it. `from`/`to` are agent names, or `main` for the root. */
export type AgentMessage = {
	readonly from: string;
	readonly to: string;
	readonly fromConversationId: ConversationId;
	readonly toConversationId: ConversationId;
	readonly text: string;
	readonly at: number;
};

/** The `makora.agent-messages` session document: the newest messages between the session's agents, oldest first. */
export type AgentMessageLog = {
	readonly messages: AgentMessage[];
};
