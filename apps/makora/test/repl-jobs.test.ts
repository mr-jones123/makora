import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { pythonDetails } from "../src/repl/details.ts";
import {
	JOB_RESULT_ENTRY,
	type JobRecord,
	JobRunner,
	type JobStore,
	JobsDoc,
	jobResultBody,
	jobResultText,
} from "../src/repl/jobs.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession, type SessionMeta } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

type Workspace = { readonly home: string; readonly repo: string };

/** A temp makora home and a git repository with one commit. */
function workspace(): Workspace {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-jobs-")));
	const where = { home: join(root, "home"), repo: join(root, "repo") };
	writeSettings(where.home);
	mkdirSync(where.repo);
	writeFileSync(join(where.repo, "README.md"), "# demo\n");
	git(where.repo, ["init", "-q", "-b", "main"]);
	git(where.repo, ["add", "README.md"]);
	git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"]);
	return where;
}

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function open(where: Workspace, meta?: SessionMeta): Promise<{ session: MakoraSession; meta: SessionMeta }> {
	const app = openApp(where.home, true);
	const opened = meta ?? createSession(app.paths.sessions, where.repo);
	return { session: await openSession(app, opened, {}, context), meta: opened };
}

/** Run `code` as one cell of `conversation` (the fake model runs a fenced python block); its result text and details. */
async function cell(conversation: Conversation, code: string) {
	const settled = await (
		await conversation.submit({ type: "input", content: `\`\`\`python\n${code}\n\`\`\`` }, context)
	).wait(context);
	assert.equal(settled.status, "done");
	const page = await conversation.entries({ order: "descending" }, 50, undefined, context);
	for (const entry of page.items) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "python") {
			return { text: messageText(message), details: pythonDetails(message.details) };
		}
	}
	throw new Error("no python cell");
}

async function entries(conversation: Conversation): Promise<readonly EntryRecord[]> {
	return (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
}

/** The `<job_result>` entries of `conversation`, oldest first. */
async function jobResults(conversation: Conversation) {
	return (await entries(conversation)).flatMap((entry) =>
		entry.kind === JOB_RESULT_ENTRY
			? [{ data: entry.data as { id: string; status: string; text: string }, input: messageText(entry.model![0]!) }]
			: [],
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

describe("background jobs", () => {
	it("gives a command that ends within yield_after its BashResult, as Durable's bash did", async () => {
		const { session } = await open(workspace());
		try {
			const ran = await cell(
				session.root,
				[
					'r = await bash("echo hi")',
					"print(type(r).__name__, r.exit_code, r.output.strip())",
					'print("exit", (await bash("exit 3")).exit_code)',
					"try:",
					'    await bash("sleep 5", timeout=0.2)',
					"except HostError as error:",
					'    print("raised:", error)',
				].join("\n"),
			);
			assert.match(ran.text, /BashResult 0 hi/);
			assert.match(ran.text, /exit 3/);
			assert.match(ran.text, /raised: Command timed out after 0\.2 seconds/);
			assert.deepEqual(
				ran.details?.calls?.map((call) => [call.name, call.isError]),
				[
					["bash", false],
					["bash", true],
					["bash", true],
				],
			);
			assert.equal(ran.details?.jobs, undefined);
		} finally {
			await session.close();
		}
	});

	it("gives a result with a job for a command outliving yield_after, which runs on and gives the same result", async () => {
		const { session } = await open(workspace());
		try {
			const ran = await cell(
				session.root,
				[
					'j = await bash("echo started; sleep 0.6; echo done", yield_after=0.1)',
					"print(type(j).__name__, j.running, repr(j.output_so_far.strip()))",
					"for field in ('output', 'exit_code'):",
					"    try:",
					"        getattr(j, field)",
					"    except JobRunning as error:",
					'        print(field, "raised:", error)',
					"print(j)",
					"r = await j.job.result()",
					"print(type(r).__name__, r.exit_code, r.output.strip(), j.running)",
					"print(await jobs.list())",
				].join("\n"),
			);
			assert.match(ran.text, /BashResult True 'started'/);
			assert.match(
				ran.text,
				/output raised: bash is still running as job-\w+ after 0\.1 s: `await <result>\.job\.result\(\)`/,
			);
			assert.match(ran.text, /exit_code raised: bash is still running as job-\w+/);
			assert.match(ran.text, /started\n\[bash is still running as job-\w+ after 0\.1 s/);
			assert.match(ran.text, /BashResult 0 started\ndone False/);
			assert.match(ran.text, /'status': 'done', 'exitCode': 0/);
			assert.equal(ran.details?.jobs?.length, 1);
			// The cell took the result itself, so the conversation is not told again.
			await sleep(300);
			assert.deepEqual(await jobResults(session.root), []);
		} finally {
			await session.close();
		}
	});

	it("stops a cancelled job and the processes it started", async () => {
		const where = workspace();
		const { session } = await open(where);
		try {
			const ran = await cell(
				session.root,
				[
					'j = (await bash("sleep 1; touch late.txt", yield_after=0.1)).job',
					"print((await j.cancel())['status'])",
					"try:",
					"    await j.result()",
					"except HostError as error:",
					'    print("raised:", error)',
				].join("\n"),
			);
			assert.match(ran.text, /cancelled/);
			assert.match(ran.text, /raised: job job-\w+ was cancelled/);
			await sleep(1_500);
			assert.equal(existsSync(join(where.repo, "late.txt")), false);
		} finally {
			await session.close();
		}
	});

	it("tells the conversation when a job ends with no cell waiting, and that starts a run", async () => {
		const { session } = await open(workspace());
		try {
			const started = await cell(
				session.root,
				'j = await bash("sleep 0.5; echo finished", yield_after=0.1)\nprint(j.job.id)',
			);
			const id = /job-\w+/.exec(started.text)![0];
			const [result] = await until("the job's result", async () => {
				const found = await jobResults(session.root);
				return found.length === 0 ? undefined : found;
			});
			assert.equal(result!.data.id, id);
			assert.equal(result!.data.status, "done");
			assert.match(result!.input, new RegExp(`<job_result id="${id}" status="done" exit="0">`));
			assert.match(result!.input, /finished/);
			// The input started a run: the fake model answered it.
			await session.root.waitForIdle(context);
			const last = (await entries(session.root)).at(-1);
			assert.equal(last?.kind, "pi.assistant");
		} finally {
			await session.close();
		}
	});

	it("reports a job a previous process left running as lost, once, in the commit that records it", async () => {
		const where = workspace();
		const first = await open(where);
		// A job only exists after the user typed: a session nothing was typed in is removed when it closes.
		await (await first.session.submit(first.session.root, "start", context))?.wait(context);
		const left: JobRecord = {
			id: "job-left0001",
			conversationId: first.session.root.id,
			command: "npm run build",
			cwd: where.repo,
			startedAt: Date.now() - 60_000,
			state: { kind: "running" },
		};
		await first.session.harness.commit(async (tx) => {
			(await tx.doc(JobsDoc)).jobs[left.id] = left;
		}, context);
		await first.session.close();
		const again = await open(where, first.meta);
		try {
			const [result] = await until("the lost job's report", async () => {
				const found = await jobResults(again.session.root);
				return found.length === 0 ? undefined : found;
			});
			assert.equal(result!.data.status, "lost");
			assert.match(result!.input, /<job_result id="job-left0001" status="lost">/);
			// The report and the record are one commit: once the input is there, the record says lost.
			const records = await again.session.harness.snapshot(JobsDoc, context);
			assert.equal(records?.jobs[left.id]?.state.kind, "lost");
			await again.session.root.waitForIdle(context);
		} finally {
			await again.session.close();
		}
		const third = await open(where, first.meta);
		try {
			assert.equal((await jobResults(third.session.root)).length, 1);
		} finally {
			await third.session.close();
		}
	});

	it("records a lost job it cannot report as lost without telling, and leaves the jobs of this process alone", async () => {
		const notes: string[] = [];
		const runner = new JobRunner((note) => notes.push(note));
		const fake = fakeStore(new Set(["job-gone0001"]));
		runner.attach(fake.store);
		const mine = runner.start(1 as ConversationId, "sleep 0.3", tmpdir(), undefined);
		await runner.detach(mine.id);
		fake.setRunning([...fake.saved, left("job-left0002"), left("job-gone0001")]);
		await runner.reportLost();
		assert.deepEqual(
			fake.told.map((record) => `${record.id} ${record.state.kind}`),
			["job-left0002 lost"],
		);
		assert.match(notes[0] ?? "", /^Job job-gone0001 lost, but its conversation could not be told: gone$/);
		assert.equal(fake.saved.at(-1)?.id, "job-gone0001");
		assert.equal(fake.saved.at(-1)?.state.kind, "lost");
		// This process's own job ran on, with no cell waiting, and was told as done, never as lost.
		await sleep(600);
		assert.deepEqual(
			fake.told.filter((record) => record.id === mine.id).map((record) => record.state.kind),
			["done"],
		);
	});

	it("hands a job that ended before its cell let go to the cell, and keeps no job whose cell has its result", async () => {
		const runner = new JobRunner(() => {});
		const fake = fakeStore();
		runner.attach(fake.store);
		const quick = runner.start(1 as ConversationId, "true", tmpdir(), undefined);
		await sleep(300);
		// The cell stopped waiting just as the command ended: detaching gives the ended job back, not a background one.
		const detached = await runner.detach(quick.id);
		assert.equal(detached.state.kind, "done");
		assert.deepEqual(runner.list(1 as ConversationId), []);
		assert.throws(() => runner.get(quick.id), /no job/);
		const waited = runner.start(1 as ConversationId, "echo hi", tmpdir(), undefined);
		assert.equal((await runner.wait(waited.id, undefined, undefined)).kind, "ended");
		assert.throws(() => runner.get(waited.id), /no job/);
		await sleep(100);
		assert.deepEqual([fake.saved, fake.told], [[], []]);
	});

	it("announces each change of its jobs and lists a conversation's running background jobs", async () => {
		const runner = new JobRunner(() => {});
		runner.attach(fakeStore().store);
		let changes = 0;
		const stop = runner.onChange(() => changes++);
		const job = runner.start(1 as ConversationId, "sleep 0.3", tmpdir(), undefined);
		assert.equal(changes, 1);
		assert.deepEqual(runner.running(1 as ConversationId), []);
		await runner.detach(job.id);
		assert.equal(changes, 2);
		assert.deepEqual(
			runner.running(1 as ConversationId).map((record) => record.id),
			[job.id],
		);
		assert.deepEqual(runner.running(2 as ConversationId), []);
		await runner.wait(job.id, undefined, undefined);
		assert.equal(changes, 3);
		assert.deepEqual(runner.running(1 as ConversationId), []);
		stop();
		runner.start(1 as ConversationId, "true", tmpdir(), undefined);
		assert.equal(changes, 3);
	});

	it("tells the user when a record cannot be saved, and the job still ends", async () => {
		const notes: string[] = [];
		const runner = new JobRunner((note) => notes.push(note));
		runner.attach({
			save: async () => {
				throw new Error("disk full");
			},
			tell: async () => {},
			running: async () => [],
		});
		const job = runner.start(1 as ConversationId, "sleep 0.2", tmpdir(), undefined);
		assert.equal((await runner.wait(job.id, 0.05, undefined)).kind, "running");
		await runner.detach(job.id);
		const ended = await runner.wait(job.id, undefined, undefined);
		assert.equal(ended.record.state.kind, "done");
		assert.equal(notes.length, 2);
		assert.match(notes[0]!, /could not be recorded \(disk full\)/);
	});

	it("masks secrets in the records it saves and in the command of a result's entry", async () => {
		const { session } = await open(workspace());
		try {
			const key = ["sk-ant-", "api03-", "FAKE0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R"].join("");
			await cell(session.root, `j = await bash("echo ${key}; sleep 0.4", yield_after=0.1)\nprint(j.job.id)`);
			const [result] = await until("the job's result", async () => {
				const found = await jobResults(session.root);
				return found.length === 0 ? undefined : found;
			});
			const entry = (await entries(session.root)).find((each) => each.kind === JOB_RESULT_ENTRY)!;
			assert.match((entry.data as { command: string }).command, /\[REDACTED:anthropic_key\]/);
			assert.doesNotMatch(result!.input, new RegExp(key));
			const stored = JSON.stringify((await session.harness.snapshot(JobsDoc, context))?.jobs[result!.data.id]);
			assert.doesNotMatch(stored, new RegExp(key));
			assert.match(stored, /\[REDACTED:anthropic_key\]/);
		} finally {
			await session.close();
		}
	});
});

/** A record of a job a previous process left running. */
function left(id: string): JobRecord {
	return {
		id,
		conversationId: 1 as ConversationId,
		command: "make",
		cwd: "/",
		startedAt: 0,
		state: { kind: "running" },
	};
}

/** An in-memory job store whose `tell` fails for the ids in `unreachable`, as for a conversation removed since. */
function fakeStore(unreachable: ReadonlySet<string> = new Set()) {
	const saved: JobRecord[] = [];
	const told: JobRecord[] = [];
	let running: JobRecord[] = [];
	const store: JobStore = {
		save: async (record) => {
			saved.push(record);
		},
		tell: async (record) => {
			if (unreachable.has(record.id)) throw new Error("gone");
			told.push(record);
		},
		running: async () => running,
	};
	return {
		store,
		saved,
		told,
		setRunning: (records: JobRecord[]) => {
			running = records;
		},
	};
}

describe("a job result's body", () => {
	const ended = (state: JobRecord["state"]): JobRecord => ({
		id: "job-1",
		conversationId: 1 as ConversationId,
		command: "npm test",
		cwd: "/repo",
		startedAt: 0,
		state,
	});

	it("says why a job failed, then its output and the file with all of it, as the model reads them", () => {
		const record = ended({
			kind: "failed",
			message: "Command timed out after 60 seconds",
			output: { output: "ok 1\nok 2\n", truncated: true, fullOutputPath: "/tmp/out.log" },
			at: 1,
		});
		const body = "Command timed out after 60 seconds\nok 1\nok 2\nFull output: /tmp/out.log";
		assert.equal(jobResultBody(record), body);
		assert.equal(
			jobResultText(record),
			`<job_result id="job-1" status="failed">\n$ npm test\n${body}\n</job_result>`,
		);
	});

	it("says a lost job ended with makora, and is empty for a job that printed nothing", () => {
		assert.match(jobResultBody(ended({ kind: "lost", at: 1 })), /makora stopped while the job ran/);
		const quiet = ended({ kind: "done", result: { output: "", truncated: false, exitCode: 0 }, at: 1 });
		assert.equal(jobResultBody(quiet), "");
	});
});
