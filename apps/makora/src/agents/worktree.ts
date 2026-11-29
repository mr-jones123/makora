// A subagent's files: where its worktree goes (review checkouts under the review root, write branches under the write
// root), adding it again when it went missing, the project's setup command once the user approved it, committing a
// write child's work, deleting the folder once a run settles, and removing the worktree.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { GitWrites } from "../git/writes.ts";
import { git, MAKORA_AUTHOR } from "../repl/git-tree.ts";
import { addWorktree, findRepo, type RepoPlace, removeWorktree, worktreePath } from "../worktrees.ts";
import type { AgentMode, AgentRecord, AgentResult, AgentWorktree } from "./types.ts";

/** The worktree roots, resolved from the settings and their defaults. */
export type WorktreeRoots = { readonly review: string; readonly write: string };

/** Where a new child's files come from, decided before its conversation id is known. */
export type AgentPlacement =
	| {
			readonly kind: "worktree";
			readonly repo: RepoPlace;
			readonly root: string;
			readonly baseRef: string;
			readonly baseCommit: string;
	  }
	| { readonly kind: "shared"; readonly cwd: string };

/**
 * Place a `mode` child of the conversation working in `cwd`: a worktree of its repository at `ref` (review) or on a
 * branch from `ref` (write), or the shared folder outside git. Throws when `ref` names no commit.
 */
export async function placeAgent(
	cwd: string,
	mode: AgentMode,
	ref: string,
	roots: WorktreeRoots,
): Promise<AgentPlacement> {
	const repo = await findRepo(cwd);
	if (repo === undefined) return { kind: "shared", cwd };
	const baseCommit = await git(repo.top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => {
		throw new Error(`${ref} names no commit in ${repo.top}`);
	});
	return { kind: "worktree", repo, root: mode === "review" ? roots.review : roots.write, baseRef: ref, baseCommit };
}

/** The child's worktree once its conversation id is known; a write child's branch is unique per session and child. */
export function locateAgent(
	placement: AgentPlacement,
	mode: AgentMode,
	name: string,
	sessionId: string,
	id: ConversationId,
): AgentWorktree {
	if (placement.kind === "shared") return { kind: "shared", cwd: placement.cwd };
	const root = worktreePath(placement.root, placement.repo, sessionId, id);
	return {
		kind: "worktree",
		repository: placement.repo.top,
		cwd: join(root, placement.repo.relative),
		root,
		baseCommit: placement.baseCommit,
		baseRef: placement.baseRef,
		...(mode === "write" ? { branch: `makora/${name}-${sessionId.slice(-6)}-${id}` } : {}),
	};
}

/**
 * Give the child its worktree when it has none: before it first runs, and when the folder is gone (deleted when its
 * last run settled, or a review checkout in a cleaned temp folder) before its next cell. A review checkout comes back at
 * the same commit, a write worktree on its branch. Returns whether it was added now.
 */
export async function ensureAgentWorktree(worktree: AgentWorktree, writes: GitWrites): Promise<boolean> {
	if (worktree.kind === "shared" || existsSync(worktree.root)) return false;
	const place = await repositoryPlace(worktree);
	if (place === undefined) {
		throw new Error(`its repository ${worktree.repository} is gone; it comes back when its parent runs again`);
	}
	// Checked again in the queue: of two calls racing to add it, only the one that adds it runs the setup command.
	const added = await writes.run(place, async () => {
		if (existsSync(worktree.root)) return false;
		await addWorktree(
			place,
			worktree.root,
			worktree.branch === undefined
				? { kind: "detached", commit: worktree.baseCommit }
				: { kind: "branch", branch: worktree.branch, base: worktree.baseCommit },
		);
		return true;
	});
	// The parent's folder may be one git does not track, such as an empty or ignored one.
	mkdirSync(worktree.cwd, { recursive: true });
	return added;
}

type Worktree = Extract<AgentWorktree, { readonly kind: "worktree" }>;

/**
 * Where git commands for the worktree's repository run: the repository's folder, or once that is gone, its common git
 * dir, found from the worktree. A grandchild's repository is its parent's worktree, deleted when the parent's run
 * settled. Undefined when neither is on disk.
 */
async function repositoryPlace(worktree: Worktree): Promise<string | undefined> {
	if (existsSync(worktree.repository)) return worktree.repository;
	if (!existsSync(worktree.root)) return undefined;
	return git(worktree.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

/** A repository's setup command a new worktree needs, and its SHA-256, which an approval names. */
export type SetupRequest = { readonly repository: string; readonly command: string; readonly sha256: string };

/** What a setup command needs from the user: their approval, and how long it may run. */
export type SetupPolicy = {
	/** Whether the user approved `request`, asking them when the session can; false when it cannot ask. */
	readonly approve: (request: SetupRequest) => Promise<boolean>;
	/** Whether the user approved `request` already; never asks. */
	readonly approved: (request: SetupRequest) => boolean;
	/** Read at each run. */
	readonly timeoutMinutes: () => number;
};

/** How preparing a new child's worktree ended. */
export type Preparation =
	| { readonly kind: "ready" }
	/** The setup command ran and exited 0. */
	| { readonly kind: "ran"; readonly output: string }
	/** The user has not approved the setup command: the child starts without it. */
	| { readonly kind: "skipped"; readonly request: SetupRequest }
	/** The worktree could not be added, or the setup command failed, ran too long or was stopped. */
	| { readonly kind: "failed"; readonly detail: string; readonly output: string };

const READY = { kind: "ready" } as const satisfies Preparation;
const STOPPED = { kind: "failed", detail: "worktree setup was stopped", output: "" } as const satisfies Preparation;

/**
 * Give a new child its worktree, then run `<repository>/.makora/settings.json`'s `worktreeSetup` in it when the user
 * approved that command for that repository. The command is killed with what it started past its time limit or once
 * `signal` aborts. Never throws: a failure is a `failed` preparation, so the anchor can stop the child and go on.
 */
export async function prepareAgent(
	worktree: AgentWorktree,
	policy: SetupPolicy,
	writes: GitWrites,
	signal: AbortSignal,
): Promise<Preparation> {
	if (worktree.kind === "shared") return READY;
	const added = await addFolder(worktree, writes);
	if (added.kind === "failed") return added;
	const request = setupRequest(worktree.repository);
	if (request === undefined) return READY;
	let approved: boolean;
	try {
		approved = await Promise.race([policy.approve(request), aborted(signal)]);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "failed", detail: `could not ask to approve its worktree setup: ${message}`, output: message };
	}
	if (signal.aborted) return STOPPED;
	if (!approved) return { kind: "skipped", request };
	return runSetup(request.command, worktree.root, policy.timeoutMinutes(), signal);
}

/**
 * Give a woken child its worktree back before its next cell when the folder is gone, and run the setup command in it as
 * a first run does, but only when the user approved that command already: a cell must not wait on a question nobody
 * may answer. `ready` when the folder was there or nothing needs to run; never throws.
 */
export async function restoreAgentWorktree(
	worktree: AgentWorktree,
	policy: SetupPolicy,
	writes: GitWrites,
	signal: AbortSignal,
): Promise<Preparation> {
	if (worktree.kind === "shared") return READY;
	const added = await addFolder(worktree, writes);
	if (added.kind !== "added") return added;
	const request = setupRequest(worktree.repository);
	if (request === undefined) return READY;
	if (!policy.approved(request)) return { kind: "skipped", request };
	return runSetup(request.command, worktree.root, policy.timeoutMinutes(), signal);
}

/** `ensureAgentWorktree` as a preparation: `added` now, `ready` when it was there, or `failed`. */
async function addFolder(
	worktree: AgentWorktree,
	writes: GitWrites,
): Promise<Extract<Preparation, { readonly kind: "ready" | "failed" }> | { readonly kind: "added" }> {
	try {
		return (await ensureAgentWorktree(worktree, writes)) ? { kind: "added" } : READY;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "failed", detail: `could not add its worktree: ${message}`, output: message };
	}
}

/** The setup request of `repository`'s `worktreeSetup`, or undefined when it sets none. */
function setupRequest(repository: string): SetupRequest | undefined {
	const command = projectSetupCommand(repository);
	if (command === undefined) return undefined;
	return { repository, command, sha256: createHash("sha256").update(command).digest("hex") };
}

/** Resolves false once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<false> {
	return new Promise((resolve) => {
		if (signal.aborted) resolve(false);
		else signal.addEventListener("abort", () => resolve(false), { once: true });
	});
}

// `.makora/settings.json` is the project's own file: the trust boundary of the setup command, which runs only once the
// user approved it.
function projectSetupCommand(repository: string): string | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(join(repository, ".makora", "settings.json"), "utf8"));
		if (typeof raw !== "object" || raw === null) return undefined;
		const { worktreeSetup } = raw as Record<string, unknown>;
		return typeof worktreeSetup === "string" && worktreeSetup.trim() !== "" ? worktreeSetup : undefined;
	} catch {
		return undefined;
	}
}

/** The setup output a notice keeps: its end, where the error is. */
const OUTPUT_LIMIT = 64 * 1024;

/**
 * Run `command` with `sh -c` in `cwd` and the trimmed environment, in a process group of its own so a kill reaches what
 * it started: after `minutes`, or once `signal` aborts.
 */
function runSetup(command: string, cwd: string, minutes: number, signal: AbortSignal): Promise<Preparation> {
	return new Promise((resolve) => {
		const child = spawn("sh", ["-c", command], { cwd, env: setupEnv(), detached: true, stdio: "pipe" });
		child.stdin.end();
		let output = "";
		const append = (chunk: Buffer): void => {
			output = (output + chunk.toString()).slice(-OUTPUT_LIMIT);
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		let killed: string | undefined;
		const kill = (why: string): void => {
			if (killed !== undefined || child.pid === undefined) return;
			killed = why;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// The group exited already.
			}
		};
		const timer = setTimeout(
			() => kill(`worktree setup timed out after ${minutes} minute${minutes === 1 ? "" : "s"}`),
			minutes * 60_000,
		);
		const onAbort = (): void => kill(STOPPED.detail);
		signal.addEventListener("abort", onAbort, { once: true });
		const finish = (code: number | null, error?: Error): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			const text = `$ ${command}\n${output}${error === undefined ? "" : error.message}`.trimEnd();
			if (killed !== undefined) resolve({ kind: "failed", detail: killed, output: `${text}\n${killed}` });
			else if (code === 0) resolve({ kind: "ran", output: text });
			else resolve({ kind: "failed", detail: "worktree setup failed", output: text });
		};
		child.on("error", (error) => finish(null, error));
		child.on("close", (code) => finish(code));
		// A killed command's own children may hold its output open; its exit is the end then.
		child.on("exit", (code) => {
			if (killed !== undefined) finish(code);
		});
		if (signal.aborted) onAbort();
	});
}

// Credentials a setup command has no use for: anything named like a key, token or secret, and what pi-ai reads for
// provider auth under other names.
const SECRET_NAME = /(_API_KEY|_TOKEN|_SECRET)$/;
const PROVIDER_AUTH = new Set([
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_PROFILE",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ANTHROPIC_FEDERATION_RULE_ID",
	"ANTHROPIC_IDENTITY_TOKEN_FILE",
	"ANTHROPIC_ORGANIZATION_ID",
	"ANTHROPIC_SERVICE_ACCOUNT_ID",
	"ANTHROPIC_WORKSPACE_ID",
]);

/** makora's environment without provider credentials. */
function setupEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !SECRET_NAME.test(name) && !PROVIDER_AUTH.has(name)),
	);
}

/** What became of a settled child's worktree folder: deleted, or none to delete; or kept, since deleting it failed. */
export type FolderRelease =
	| { readonly kind: "released" }
	| { readonly kind: "kept"; readonly folder: string; readonly error: string };

const RELEASED: FolderRelease = { kind: "released" };

/**
 * What a finished child hands back, and its worktree folder deleted. A write child's uncommitted changes are committed
 * to its branch first, so a rerun after a crash finds nothing left to commit and returns the same head, read from the
 * branch since the folder may be gone by then.
 */
export async function finishedResult(
	record: AgentRecord,
	summary: string,
	writes: GitWrites,
): Promise<{ readonly result: AgentResult; readonly folder: FolderRelease }> {
	const { worktree } = record;
	if (worktree.kind === "shared") return { result: { mode: "shared", summary }, folder: RELEASED };
	const title = summary.split("\n").find((line) => line.trim() !== "") ?? "work";
	const place = (await repositoryPlace(worktree)) ?? worktree.repository;
	// One queued write from the commit through the deletion, so a merge or removal cannot come in between.
	return writes.run(place, async () => {
		await commitUncommitted(record, `${record.name}: ${title.slice(0, 72)}`, summary);
		const { branch } = worktree;
		// Only a write worktree has a branch.
		if (branch === undefined)
			return { result: { mode: "review", summary }, folder: await deleteFolder(worktree, place) };
		const headCommit = await git(place, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
		const stat = await diffStat(place, worktree.baseCommit, headCommit);
		const result: AgentResult = { mode: "write", summary, headCommit, diffStat: stat };
		return { result, folder: await deleteFolder(worktree, place) };
	});
}

/**
 * Settle an unfinished child's worktree: commit what a write child left uncommitted to its branch (see `commitWork`),
 * then delete the folder, keeping the branch. A failed commit throws and keeps the folder with the work in it.
 */
export async function releaseAgentWorktree(
	record: AgentRecord,
	title: string,
	body: string,
	writes: GitWrites,
): Promise<FolderRelease> {
	const { worktree } = record;
	if (worktree.kind === "shared") return RELEASED;
	const place = (await repositoryPlace(worktree)) ?? worktree.repository;
	return writes.run(place, async () => {
		await commitUncommitted(record, title, body);
		return deleteFolder(worktree, place);
	});
}

/**
 * Delete the worktree's folder from `place` inside a queued write. A failure is returned, not thrown: the work is on
 * the branch already.
 */
async function deleteFolder(worktree: Worktree, place: string): Promise<FolderRelease> {
	if (!existsSync(worktree.root)) return RELEASED;
	try {
		await removeWorktree(place, worktree.root);
		return RELEASED;
	} catch (error) {
		return { kind: "kept", folder: worktree.root, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Commit what write child `record` left uncommitted to its branch, as makora. The repository's hooks and commit signing
 * are skipped: a failing hook or a signing key waiting for a passphrase must not lose or hold up the child's work.
 * Does nothing for a review child, a clean tree, or a worktree that is not on disk.
 */
export async function commitWork(record: AgentRecord, title: string, body: string, writes: GitWrites): Promise<void> {
	const { worktree } = record;
	if (record.mode !== "write" || worktree.kind !== "worktree") return;
	await writes.run(worktree.root, () => commitUncommitted(record, title, body));
}

/** `commitWork` inside a queued write. */
async function commitUncommitted(record: AgentRecord, title: string, body: string): Promise<void> {
	const { worktree } = record;
	if (record.mode !== "write" || worktree.kind !== "worktree" || !existsSync(worktree.root)) return;
	const top = worktree.root;
	if ((await git(top, ["status", "--porcelain"])).length === 0) return;
	const env = { ...process.env, ...MAKORA_AUTHOR };
	await git(top, ["add", "-A"], env);
	const message = ["-m", title, ...(body === "" ? [] : ["-m", body])];
	const unhooked = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
	await git(top, [...unhooked, "commit", "--no-verify", "-q", ...message], env);
}

async function diffStat(
	top: string,
	base: string,
	head: string,
): Promise<{ files: number; added: number; removed: number }> {
	const lines = (await git(top, ["diff", "--numstat", base, head])).split("\n").filter((line) => line !== "");
	let added = 0;
	let removed = 0;
	for (const line of lines) {
		// Binary files show `-` for both counts.
		const [plus, minus] = line.split("\t");
		added += Number.parseInt(plus ?? "", 10) || 0;
		removed += Number.parseInt(minus ?? "", 10) || 0;
	}
	return { files: lines.length, added, removed };
}

/**
 * Delete the child's worktree. A merged write child's branch goes too; an unmerged one is kept, with what the child left
 * uncommitted committed to it first. Converges.
 */
export async function removeAgentWorktree(record: AgentRecord, merged: boolean, writes: GitWrites): Promise<void> {
	const { worktree } = record;
	if (worktree.kind === "shared") return;
	const place = await repositoryPlace(worktree);
	// Nothing of it is on disk to remove; `makora rm` prunes the repository and deletes the branch later.
	if (place === undefined) return;
	await writes.run(place, async () => {
		if (!merged) await commitUncommitted(record, `${record.name}: unfinished work (removed)`, "");
		await removeWorktree(place, worktree.root);
		if (merged && worktree.branch !== undefined) {
			await git(place, ["branch", "-D", worktree.branch]).catch(() => undefined);
		}
	});
}
