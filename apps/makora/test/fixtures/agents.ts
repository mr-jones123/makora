// Shared helpers for the subagent test files: a temp makora home, a git repo, and joins on session state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { AgentsDoc, SlotsDoc, WaitersDoc } from "../../src/agents/docs.ts";
import { AGENT_RESULT_ENTRY, type AgentResultData } from "../../src/agents/prompts.ts";
import type { AgentRecord } from "../../src/agents/types.ts";
import { openApp } from "../../src/app.ts";
import { type MakoraSession, type OpenOptions, openSession } from "../../src/session.ts";
import { createSession } from "../../src/sessions.ts";
import { messageText } from "../../src/transcript-rows.ts";
import { writeSettings as writeHomeSettings } from "./settings.ts";

export const context = BACKGROUND_CONTEXT;

export type Workspace = {
	readonly home: string;
	readonly repo: string;
	readonly review: string;
	readonly write: string;
};

/** A temp makora home whose settings put worktrees under the temp folder, and a git repository with one commit. */
export function workspace(settings: Record<string, unknown> = {}): Workspace {
	// The real path: git reports top levels with macOS's /var -> /private/var link resolved.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-agents-")));
	const where = {
		home: join(root, "home"),
		repo: join(root, "repo"),
		review: join(root, "review-worktrees"),
		write: join(root, "write-worktrees"),
	};
	mkdirSync(where.home);
	mkdirSync(where.repo);
	writeHomeSettings(where.home, { worktrees: { review: where.review, write: where.write }, ...settings });
	writeFileSync(join(where.repo, "README.md"), "# demo\n");
	git(where.repo, ["init", "-q", "-b", "main"]);
	git(where.repo, ["add", "README.md"]);
	git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"]);
	return where;
}

export function open(where: Workspace, options: OpenOptions = {}): Promise<MakoraSession> {
	const app = openApp(where.home, true);
	return openSession(app, createSession(app.paths.sessions, where.repo), options, context);
}

/** Write the home's settings: worktrees under the workspace, and `agents`. */
export function writeSettings(where: Workspace, agents: Record<string, unknown>): void {
	const worktrees = { review: where.review, write: where.write };
	writeHomeSettings(where.home, { worktrees, agents });
}

/** Set the repository's worktree setup command. */
export function setupCommand(where: Workspace, command: string): void {
	mkdirSync(join(where.repo, ".makora"), { recursive: true });
	writeFileSync(join(where.repo, ".makora", "settings.json"), JSON.stringify({ worktreeSetup: command }));
}

/** The settings entry that approves `command` as the setup of the workspace's repository. */
export function approval(where: Workspace, command: string) {
	return { repository: where.repo, sha256: createHash("sha256").update(command).digest("hex") };
}

/** Run `code` in a cell that prints `error: <message>` when it raises. */
export function guarded(code: string): string {
	return `try:\n    ${code.replaceAll("\n", "\n    ")}\nexcept Exception as error:\n    print("error:", error)`;
}

/** Wait until the anchor of `conversation`'s child `name` has ended. */
export async function anchorEnded(session: MakoraSession, conversation: Conversation, name: string): Promise<void> {
	const runtime = (await session.harness.snapshot(AgentsDoc, conversation.id, context))!.runtime[name]!;
	await until(`${name}'s anchor to end`, async () => {
		const graph = await session.harness.watchTaskGraph(context);
		const live = Object.hasOwn(graph.value.tasks, String(runtime.anchor));
		await graph.stop();
		return live ? undefined : true;
	});
}

/** Wait until the anchor of `conversation`'s finished child `name` sleeps again: its notify and report steps are over. */
export async function anchorRested(session: MakoraSession, conversation: Conversation, name: string): Promise<void> {
	await until(`${name}'s anchor to rest`, async () => {
		const doc = (await session.harness.snapshot(AgentsDoc, conversation.id, context))!;
		const kind = doc.agents[name]!.state.kind;
		if (kind === "queued" || kind === "running") return undefined;
		const graph = await session.harness.watchTaskGraph(context);
		const anchor = graph.value.tasks[String(doc.runtime[name]!.anchor)];
		await graph.stop();
		return anchor?.state.status === "sleeping" ? true : undefined;
	});
}

/** Spawn the root's review child `reviewer` and wait for its first run: its conversation and when that run ended. */
export async function finishedReviewer(session: MakoraSession): Promise<{ child: Conversation; firstAt: number }> {
	await cell(session.root, 'await spawn("reviewer", "review", mode="review")');
	const first = (await settled(session, session.root, ["reviewer"])).reviewer!;
	assert.ok(first.state.kind === "done");
	return { child: (await session.harness.conversation(first.conversationId, context))!, firstAt: first.state.at };
}

/** The done state of the root's child `name` once a round of it ended after `at`. */
export function doneAfter(session: MakoraSession, name: string, at: number) {
	return until(`${name}'s next result`, async () => {
		const state = (await records(session, session.root.id))[name]!.state;
		return state.kind === "done" && state.at > at ? state : undefined;
	});
}

/** How many `<agent_result>` entries of child `name` the root has, once the child's anchor and the root are at rest. */
export async function resultReports(session: MakoraSession, name: string): Promise<number> {
	await anchorRested(session, session.root, name);
	await session.root.waitForIdle(context);
	const page = await session.root.entries({}, 200, undefined, context);
	return page.items.filter(
		(entry) => entry.kind === AGENT_RESULT_ENTRY && (entry.data as AgentResultData).name === name,
	).length;
}

export function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export async function ask(conversation: Conversation, text: string): Promise<void> {
	const settled = await (await conversation.submit({ type: "input", content: text }, context)).wait(context);
	assert.equal(settled.status, "done");
}

/** Run `code` as one cell of `conversation` (the fake model runs a fenced python block) and return its output. */
export async function cell(conversation: Conversation, code: string): Promise<string> {
	await ask(conversation, `\`\`\`python\n${code}\n\`\`\``);
	const page = await conversation.entries({ order: "descending" }, 50, undefined, context);
	for (const entry of page.items) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "python") return messageText(message);
	}
	throw new Error("no python cell");
}

/** Wait until every named child of `conversation` is in a state other than queued or running; their records. */
export function settled(session: MakoraSession, conversation: Conversation, names: readonly string[]) {
	return until(`${names.join(", ")} to finish`, async () => {
		const children = await records(session, conversation.id);
		const finished = names.every((name) => {
			const kind = children[name]?.state.kind;
			return kind !== undefined && kind !== "queued" && kind !== "running";
		});
		return finished ? children : undefined;
	});
}

/** The output of the newest `tool` result of `conversation`. */
export async function lastResult(conversation: Conversation, tool: string): Promise<string> {
	const page = await conversation.entries({ order: "descending" }, 100, undefined, context);
	for (const entry of page.items) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === tool) return messageText(message);
	}
	throw new Error(`no ${tool} result`);
}

/** The records of conversation `id`'s children, by name. */
export async function records(session: MakoraSession, id: ConversationId): Promise<Record<string, AgentRecord>> {
	return { ...(await session.harness.snapshot(AgentsDoc, id, context))?.agents };
}

// Children run real kernels and a fake model streaming at a fixed rate, so the test waits on committed state with a
// deadline rather than on a fake clock.
export async function until<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

/** The user's tree as git sees it: status, HEAD, branch and the staged files. */
export function userTree(repo: string) {
	return {
		status: git(repo, ["status", "--porcelain"]),
		head: git(repo, ["rev-parse", "HEAD"]),
		branch: git(repo, ["branch", "--show-current"]),
		staged: git(repo, ["diff", "--cached", "--name-only"]),
	};
}

/** Wait until a `wait_agents` call of conversation `id` is parked waiting for messages. */
export function parkedForMessages(session: MakoraSession, id: ConversationId) {
	return until("a parked wait_agents", async () => {
		const waiters = (await session.harness.snapshot(WaitersDoc, id, context))?.waiters ?? {};
		return Object.values(waiters).some((waiter) => waiter.messages && !waiter.fired) ? true : undefined;
	});
}

/** The session's running slots. */
export async function slots(session: MakoraSession) {
	return (await session.harness.snapshot(SlotsDoc, context))!;
}

/** Wait until the anchor of `parentId`'s child `name` holds the session's only running slot; that anchor. */
export function holdsSlot(session: MakoraSession, parentId: ConversationId, name: string) {
	return until(
		`${name} to hold the slot`,
		async () => {
			const anchor = (await session.harness.snapshot(AgentsDoc, parentId, context))?.runtime[name]?.anchor;
			const { running } = await slots(session);
			return anchor !== undefined && running.length === 1 && running[0] === anchor ? anchor : undefined;
		},
		20_000,
	);
}

/** The texts of the `makora.notice` entries of conversation `id`, oldest first. */
export async function notices(session: MakoraSession, id: ConversationId): Promise<string[]> {
	const conversation = (await session.harness.conversation(id, context))!;
	const page = await conversation.entries({ order: "ascending" }, 200, undefined, context);
	// Written by the anchor, always with a text.
	return page.items.flatMap((entry) =>
		entry.kind === "makora.notice" ? [(entry.data as { readonly text: string }).text] : [],
	);
}
