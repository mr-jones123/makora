// The wire protocol between makora and a Python kernel: one JSON object per line on the kernel's stdin and stdout.
// `apps/makora/python/makora_rlm/protocol.py` mirrors these shapes; change both together.

/** Kernel protocol version; the kernel reports it in `ready` and the host refuses a mismatch. */
export const KERNEL_PROTOCOL_VERSION = 2;

/** A request id the host assigns; replies carry it back. */
export type RequestId = string;

/** Messages makora writes to the kernel. */
export type HostMessage =
	| ExecuteRequest
	| { readonly type: "interrupt"; readonly id: RequestId }
	| SnapshotRequest
	| RestoreRequest
	| MergeRequest
	| HostReply
	| { readonly type: "shutdown" };

/** Run one cell in the kernel's persistent namespace; top-level `await` is allowed. */
export interface ExecuteRequest {
	readonly type: "execute";
	readonly id: RequestId;
	readonly code: string;
	/** The cell is interrupted (KeyboardInterrupt) after this long; the kernel is restarted if it ignores that. */
	readonly timeoutMs: number;
}

/**
 * Pickle the namespace's variables that changed since `previous` into `blobDir` (content-addressed:
 * `<blobDir>/sha256/<first two hex>/<rest>`), and report every variable's blob. Unchanged variables keep their blob.
 */
export interface SnapshotRequest {
	readonly type: "snapshot";
	readonly id: RequestId;
	readonly blobDir: string;
	readonly previous: SnapshotManifest | undefined;
	/** Variables larger than this are dropped with reason `over_cap`. */
	readonly maxVariableBytes: number;
}

/** Load a snapshot into a fresh namespace: imports first, then each variable's blob. */
export interface RestoreRequest {
	readonly type: "restore";
	readonly id: RequestId;
	readonly blobDir: string;
	readonly manifest: SnapshotManifest;
}

/**
 * Merge a side kernel's changes into this kernel's namespace: replay `imports`, load each blob's `names` into the
 * namespace or into `side_conflicts`, and remove `remove`.
 */
export interface MergeRequest {
	readonly type: "merge";
	readonly id: RequestId;
	readonly blobDir: string;
	readonly plan: MergePlan;
}

/** What a merge applies; `side-merge.ts` plans it from three snapshots. */
export interface MergePlan {
	readonly imports: readonly string[];
	readonly loads: readonly {
		readonly blob: string;
		readonly names: readonly string[];
		readonly into: "namespace" | "conflicts";
	}[];
	readonly remove: readonly string[];
}

/**
 * The host's answer to a kernel's `host_request`. An error's `reason` says which exception the cell raises: `failed`
 * a `HostError`, `steered` a `MessageWaiting`, for a wait a message from the user ended.
 */
export type HostReply =
	| { readonly type: "host_reply"; readonly requestId: RequestId; readonly ok: true; readonly value: unknown }
	| {
			readonly type: "host_reply";
			readonly requestId: RequestId;
			readonly ok: false;
			readonly reason: "failed" | "steered";
			readonly error: string;
	  };

/** Messages the kernel writes to makora. */
export type KernelMessage =
	| ReadyMessage
	| { readonly type: "stream"; readonly id: RequestId; readonly stream: "stdout" | "stderr"; readonly text: string }
	| HostRequest
	| ExecuteResult
	| SnapshotResult
	| RestoreResult
	| MergeResult;

/** First line the kernel prints once it accepts requests. */
export interface ReadyMessage {
	readonly type: "ready";
	readonly protocol: number;
	readonly pid: number;
	readonly python: string;
	readonly dill: string;
}

/**
 * A call from Python into makora while cell `cellId` runs: `tool` runs a Durable tool (`read`, `write`, `edit`,
 * `bash`) as a nested call; `llm` runs one model call; `ctx` reads conversation context; `agents` runs one of the
 * subagent tools as a nested call; `quiz` hands a session-quiz bank to the `quiz_publish` tool as a nested call; `memory`
 * runs the `memory` tool (search, one claim, or a save) as a nested call; `todos` runs the `todos` tool (read or change
 * the conversation's todo list) as a nested call; `planReady` runs the `plan_ready` tool (hand a plan to the user for
 * review) as a nested call; `show` attaches an image, as base64, to the cell's result.
 */
export type HostRequest = {
	readonly type: "host_request";
	readonly requestId: RequestId;
	readonly cellId: RequestId;
} & (
	| {
			readonly method: "tool";
			readonly params: { readonly name: string; readonly args: Readonly<Record<string, unknown>> };
	  }
	| {
			readonly method: "llm";
			readonly params: { readonly prompt: string; readonly schema?: unknown; readonly model?: string };
	  }
	| {
			readonly method: "ctx";
			readonly params: { readonly what: "input" } | { readonly what: "transcript"; readonly limit: number };
	  }
	| {
			readonly method: "agents";
			readonly params: { readonly action: AgentAction; readonly args: Readonly<Record<string, unknown>> };
	  }
	| { readonly method: "quiz"; readonly params: { readonly bank: unknown } }
	| { readonly method: "memory"; readonly params: Readonly<Record<string, unknown>> }
	| { readonly method: "todos"; readonly params: Readonly<Record<string, unknown>> }
	| { readonly method: "planReady"; readonly params: Readonly<Record<string, unknown>> }
	| { readonly method: "show"; readonly params: { readonly data: string } }
	| { readonly method: "job"; readonly params: JobRequest }
);

/**
 * What `bash()` and a `Job` ask of the session's background jobs: start a command and wait up to `yield_after` seconds
 * (no limit when null), wait on one, read or cancel one, or list the conversation's.
 */
export type JobRequest =
	| {
			readonly action: "start";
			readonly command: string;
			readonly timeout: number | null;
			readonly yield_after: number | null;
	  }
	| { readonly action: "wait"; readonly id: string; readonly wait: number | null }
	| { readonly action: "get" | "cancel"; readonly id: string }
	| { readonly action: "list" };

/** What a cell asks of its subagents through the `agents` host method. */
export type AgentAction =
	| "spawn"
	| "collect"
	| "send"
	| "merge"
	| "stop"
	| "remove"
	| "finish"
	| "list"
	| "get"
	| "recent";

/** How a cell ended. */
export interface ExecuteResult {
	readonly type: "result";
	readonly id: RequestId;
	readonly status: "ok" | "error" | "interrupted";
	/** `repr` of the cell's last expression, when it had one and it was not None. */
	readonly value?: string;
	readonly error?: { readonly name: string; readonly message: string; readonly traceback: string };
	readonly durationMs: number;
	/** The kernel process's peak resident memory, for the status line. */
	readonly maxRssBytes: number;
}

/** What one cell's snapshot holds: enough to rebuild the namespace in a new kernel. */
export interface SnapshotManifest {
	readonly python: string;
	readonly dill: string;
	/** Import statements to replay before loading variables, e.g. `import pandas as pd`. */
	readonly imports: readonly string[];
	readonly vars: Readonly<Record<string, SnapshotVar>>;
	readonly dropped: readonly DroppedVar[];
}

/** One saved variable, or a group of variables that share objects and are saved as one blob. */
export interface SnapshotVar {
	/** `sha256:<hex>` of the pickled bytes. */
	readonly blob: string;
	readonly bytes: number;
	readonly type: string;
	/** Other names restored from the same blob (they refer to the same objects). */
	readonly group?: readonly string[];
}

/** A variable the snapshot could not keep. */
export interface DroppedVar {
	readonly name: string;
	readonly type: string;
	readonly reason: "unpicklable" | "over_cap";
	readonly bytes?: number;
}

export interface SnapshotResult {
	readonly type: "snapshot_result";
	readonly id: RequestId;
	readonly manifest: SnapshotManifest;
}

export interface RestoreResult {
	readonly type: "restore_result";
	readonly id: RequestId;
	readonly restored: readonly string[];
	/** Variables whose blob would not load (missing, corrupt, or bytecode from another Python), with the reason. */
	readonly failed: readonly { readonly name: string; readonly reason: string }[];
}

export interface MergeResult {
	readonly type: "merge_result";
	readonly id: RequestId;
	/** Names now holding the side kernel's value, or removed as it removed them. */
	readonly merged: readonly string[];
	/** Names both kernels changed: this kernel kept its value, the side kernel's is in `side_conflicts`. */
	readonly conflicts: readonly string[];
	readonly failed: readonly { readonly name: string; readonly reason: string }[];
}
