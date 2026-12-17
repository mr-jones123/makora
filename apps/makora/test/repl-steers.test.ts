import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryRecord, InboxItem, SubmissionId } from "@earendil-works/pi-durable";
import { AgentsDoc } from "../src/agents/docs.ts";
import { openApp } from "../src/app.ts";
import { JOB_RESULT_ENTRY, JobsDoc } from "../src/repl/jobs.ts";
import { isUserSteer, UserSteers } from "../src/repl/steers.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

type Workspace = { readonly home: string; readonly repo: string };

/** A temp makora home whose settings put worktrees under the temp folder, and a git repository with one commit. */
function workspace(): Workspace {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-steers-")));
	const where = { home: join(root, "home"), repo: join(root, "repo") };
	mkdirSync(where.home);
	mkdirSync(where.repo);
	const worktrees = { review: join(root, "review-worktrees"), write: join(root, "write-worktrees") };
	writeSettings(where.home, { worktrees });
	writeFileSync(join(where.repo, "README.md"), "# demo\n");
	git(where.repo, ["init", "-q", "-b", "main"]);
	git(where.repo, ["add", "README.md"]);
	git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"]);
	return where;
}

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function open(where: Workspace): Promise<MakoraSession> {
	const app = openApp(where.home, true);
	return openSession(app, createSession(app.paths.sessions, where.repo), {}, context);
}

/**
 * Start `code` as one cell of the root (the fake model runs a fenced python block), and resolve once the cell wrote the
 * file `started` and then had `settle` ms to reach the wait that follows.
 */
async function startCell(session: MakoraSession, where: Workspace, code: string, settle = 300): Promise<void> {
	await session.root.submit({ type: "input", content: `\`\`\`python\n${code}\n\`\`\`` }, context);
	await until("the cell to start", async () => (existsSync(join(where.repo, "started")) ? true : undefined));
	await sleep(settle);
}

async function entries(conversation: Conversation): Promise<readonly EntryRecord[]> {
	return (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
}

/** The text of the root's python result once there is one. */
function cellResult(conversation: Conversation, timeoutMs?: number): Promise<string> {
	return until(
		"the cell's result",
		async () => {
			for (const entry of await entries(conversation)) {
				const message = entry.model?.[0];
				if (message?.role === "toolResult" && message.toolName === "python") return messageText(message);
			}
			return undefined;
		},
		timeoutMs,
	);
}

/** The `<job_result>` inputs of `conversation`, oldest first. */
async function jobResults(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation)).flatMap((entry) =>
		entry.kind === JOB_RESULT_ENTRY ? [messageText(entry.model![0]!)] : [],
	);
}

async function until<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

const STARTED = 'open("started", "w").close()';

describe("UserSteers", () => {
	it("aborts every current watch of a conversation, and only of that one", () => {
		const steers = new UserSteers();
		const first = steers.watch(1 as ConversationId);
		const second = steers.watch(1 as ConversationId);
		const other = steers.watch(2 as ConversationId);
		steers.arrived(1 as ConversationId);
		assert.deepEqual([first.signal.aborted, second.signal.aborted, other.signal.aborted], [true, true, false]);
		first.stop();
		second.stop();
		other.stop();
	});

	it("leaves a stopped watch alone, and a watch started after a steer waits for the next one", () => {
		const steers = new UserSteers();
		const stopped = steers.watch(1 as ConversationId);
		stopped.stop();
		steers.arrived(1 as ConversationId);
		assert.equal(stopped.signal.aborted, false);
		const later = steers.watch(1 as ConversationId);
		assert.equal(later.signal.aborted, false);
		steers.arrived(1 as ConversationId);
		assert.equal(later.signal.aborted, true);
		// Stopping a watch a steer already ended is harmless.
		later.stop();
		steers.arrived(3 as ConversationId);
	});

	it("counts only input the user typed as a steer", () => {
		const id = 1 as SubmissionId;
		const items: InboxItem[] = [
			{ id, mode: "steer", content: "hi" },
			{ id, mode: "followUp", content: "later" },
			{ id, mode: "steer", content: "<job_result>", entry: { kind: JOB_RESULT_ENTRY, data: {} } },
			{ id, mode: "write", entry: { kind: "note", data: {} } },
		];
		assert.deepEqual(items.map(isUserSteer), [true, false, false, false]);
	});
});

describe("a steer during a cell's host wait", () => {
	it("ends job.result() at once with MessageWaiting, and the job's end arrives as a <job_result>", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await startCell(
				session,
				where,
				[STARTED, 'r = await bash("sleep 6", yield_after=1)', "await r.job.result()"].join("\n"),
				1_300,
			);
			const sent = Date.now();
			await session.submit(session.root, "hi", context, "steer");
			const text = await cellResult(session.root);
			assert.ok(Date.now() - sent < 2_000, `the cell ended ${Date.now() - sent} ms after the steer`);
			const id =
				/MessageWaiting: A message from the user is waiting: end this cell to read it\. (job-\w+) runs on in the background; its result arrives as a <job_result> message\./.exec(
					text,
				)?.[1];
			assert.ok(id !== undefined, text);
			assert.equal(session.jobs.get(id).state.kind, "running");
			const [result] = await until("the job's result", async () => {
				const found = await jobResults(session.root);
				return found.length === 0 ? undefined : found;
			});
			assert.match(result!, new RegExp(`<job_result id="${id}" status="done" exit="0">`));
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});

	it("ends a bash() wait with no yield_after, and the command goes on in the background", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await startCell(session, where, [STARTED, 'await bash("sleep 30", yield_after=None)'].join("\n"));
			const sent = Date.now();
			await session.submit(session.root, "hi", context, "steer");
			const text = await cellResult(session.root);
			assert.ok(Date.now() - sent < 2_000, `the cell ended ${Date.now() - sent} ms after the steer`);
			const id = /MessageWaiting: .* (job-\w+) runs on in the background/.exec(text)?.[1];
			assert.ok(id !== undefined, text);
			assert.equal(session.jobs.get(id).state.kind, "running");
			assert.deepEqual(
				session.jobs.list(session.root.id).map((record) => record.id),
				[id],
			);
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});

	it("ends a wait at once when the steer came before the wait started", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await startCell(
				session,
				where,
				[STARTED, "import time", "time.sleep(1.5)", 'await bash("sleep 30", yield_after=None)'].join("\n"),
				0,
			);
			const sent = Date.now();
			await session.submit(session.root, "hi", context, "steer");
			const text = await cellResult(session.root);
			assert.ok(Date.now() - sent < 3_000, `the cell ended ${Date.now() - sent} ms after the steer`);
			const id = /MessageWaiting: .* (job-\w+) runs on in the background/.exec(text)?.[1];
			assert.ok(id !== undefined, text);
			assert.equal(session.jobs.get(id).state.kind, "running");
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});

	it("ends collect() with MessageWaiting, and the children run on", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await startCell(
				session,
				where,
				['await spawn("sleeper", "doze", mode="review")', STARTED, 'await collect(["sleeper"])'].join("\n"),
				500,
			);
			const sent = Date.now();
			await session.submit(session.root, "hi", context, "steer");
			const text = await cellResult(session.root);
			assert.ok(Date.now() - sent < 2_000, `the cell ended ${Date.now() - sent} ms after the steer`);
			assert.match(
				text,
				/MessageWaiting: A message from the user is waiting: end this cell to read it\. The children run on; each reports back as an <agent_result> message\./,
			);
			const children = (await session.harness.snapshot(AgentsDoc, session.root.id, context))?.agents;
			assert.equal(children?.sleeper?.state.kind, "running");
		} finally {
			await session.close();
		}
	});

	it("is not ended by a follow-up or by another job's <job_result>", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await startCell(
				session,
				where,
				[
					'other = await bash("sleep 0.5", yield_after=0)',
					STARTED,
					'r = await bash("sleep 2.5", yield_after=None)',
					'print("waited", r.exit_code)',
				].join("\n"),
			);
			await session.submit(session.root, "later", context, "followUp");
			const text = await cellResult(session.root, 10_000);
			assert.match(text, /waited 0/);
			assert.doesNotMatch(text, /MessageWaiting/);
			const cellEnded = Date.now();
			await until("the other job's <job_result>", async () =>
				(await jobResults(session.root)).length === 1 ? true : undefined,
			);
			const other = Object.values((await session.harness.snapshot(JobsDoc, context))?.jobs ?? {}).find(
				(record) => record.command === "sleep 0.5",
			);
			assert.ok(other?.state.kind === "done" && other.state.at < cellEnded, "the other job ended during the wait");
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});
});
