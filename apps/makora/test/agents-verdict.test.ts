import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { type AgentRuntime, AgentsDoc } from "../src/agents/docs.ts";
import {
	AGENT_MESSAGE_ENTRY,
	AGENT_RESULT_ENTRY,
	type AgentMessageData,
	type AgentResultData,
	agentResultText,
} from "../src/agents/prompts.ts";
import type { AgentRecord, AgentResult, AgentState } from "../src/agents/types.ts";
import { openApp } from "../src/app.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

/** A temp makora home whose worktrees go under the temp folder, and a git repository with one commit. */
function workspace() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-verdicts-")));
	const home = join(root, "home");
	const repo = join(root, "repo");
	mkdirSync(home);
	mkdirSync(repo);
	const worktrees = { review: join(root, "review-worktrees"), write: join(root, "write-worktrees") };
	writeSettings(home, { worktrees });
	writeFileSync(join(repo, "README.md"), "# demo\n");
	for (const args of [
		["init", "-q", "-b", "main"],
		["add", "README.md"],
		["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"],
	]) {
		execFileSync("git", args, { cwd: repo });
	}
	return { home, repo };
}

function open(where: { home: string; repo: string }): Promise<MakoraSession> {
	const app = openApp(where.home, true);
	return openSession(app, createSession(app.paths.sessions, where.repo), {}, context);
}

/** Run `code` as one cell of `conversation` (the fake model runs a fenced python block) and return its output. */
async function cell(conversation: Conversation, code: string): Promise<string> {
	const input = { type: "input", content: `\`\`\`python\n${code}\n\`\`\`` } as const;
	const settled = await (await conversation.submit(input, context)).wait(context);
	assert.equal(settled.status, "done");
	const page = await conversation.entries({ order: "descending" }, 50, undefined, context);
	for (const entry of page.items) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "python") return messageText(message);
	}
	throw new Error("no python cell");
}

/** `code` as a task the fake model runs as the child's one cell. */
function task(code: string): string {
	return JSON.stringify(`\`\`\`python\n${code}\n\`\`\``);
}

/** Start a write child that runs `code`, with Python keyword arguments `more` for spawn; the output of the cell. */
function spawnWriter(session: MakoraSession, name: string, code: string, more = ""): Promise<string> {
	const call = `await spawn("${name}", ${task(code)}, mode="write"${more === "" ? "" : `, ${more}`})`;
	return cell(session.root, `try:\n    ${call}\nexcept Exception as error:\n    print("error:", error)`);
}

/** Wait for child `name`'s state to satisfy `ready`, up to a minute. */
async function stateWhen(
	session: MakoraSession,
	name: string,
	ready: (state: AgentState, runtime: AgentRuntime) => boolean,
): Promise<AgentState> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const doc = await session.harness.snapshot(AgentsDoc, session.root.id, context);
		const [record, runtime] = [doc?.agents[name], doc?.runtime[name]];
		if (record !== undefined && runtime !== undefined && ready(record.state, runtime)) return record.state;
		if (Date.now() > deadline) throw new Error(`timed out waiting on ${name}: ${JSON.stringify(record?.state)}`);
		await sleep(20);
	}
}

/** The brief child `name` started with: its first input. */
async function briefOf(session: MakoraSession, name: string): Promise<string> {
	const record = (await records(session))[name]!;
	const child = (await session.harness.conversation(record.conversationId, context))!;
	const page = await child.entries({ order: "ascending" }, 20, undefined, context);
	const first = page.items.find((entry) => entry.model?.[0]?.role === "user");
	return messageText(first!.model![0]!);
}

async function records(session: MakoraSession): Promise<Record<string, AgentRecord>> {
	return { ...((await session.harness.snapshot(AgentsDoc, session.root.id, context))?.agents ?? {}) };
}

/** Wait until child `name` is done; its result. */
async function result(session: MakoraSession, name: string): Promise<AgentResult> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const state = (await records(session))[name]?.state;
		if (state?.kind === "done") return state.result;
		if (state !== undefined && state.kind !== "queued" && state.kind !== "running") {
			throw new Error(`${name} ended ${JSON.stringify(state)}`);
		}
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
		await sleep(20);
	}
}

/** What the parent's model reads for child `name`'s result. */
async function reported(session: MakoraSession, name: string): Promise<string> {
	await session.root.waitForIdle(context);
	const page = await session.root.entries({}, 200, undefined, context);
	for (const entry of page.items) {
		if (entry.kind === AGENT_RESULT_ENTRY && (entry.data as AgentResultData).name === name) {
			return agentResultText(name, (entry.data as AgentResultData).state);
		}
	}
	throw new Error(`the parent was not told about ${name}`);
}

const WRITE_CHANGES = 'await write("CHANGES.md", "x\\n")';
const FINISH_PASSED = 'await finish("passed", "wrote it", evidence=["ran it"], changed_files=["CHANGES.md"])';

describe("finish", () => {
	it("refuses a passed verdict without evidence in the child's cell, and from the root conversation", async () => {
		const session = await open(workspace());
		try {
			const refused = await cell(session.root, 'await finish("passed", "done", evidence=[])');
			assert.match(refused, /finish is for subagents/);

			const code = `${WRITE_CHANGES}\ntry:\n    await finish("passed", "done")\nexcept Exception as error:\n    print("error:", error)`;
			await spawnWriter(session, "bare", code);
			const done = await result(session, "bare");
			assert.match(done.summary, /error: .*"passed" verdict needs evidence/);
			assert.equal(done.verdict, undefined, "the refused call recorded nothing");
			assert.equal(done.check?.outcome, "unverified");
		} finally {
			await session.close();
		}
	});

	it("verifies a verdict whose claimed files are the files the branch changed, and tells the parent", async () => {
		const session = await open(workspace());
		try {
			await spawnWriter(session, "honest", `${WRITE_CHANGES}\n${FINISH_PASSED}`);
			const done = await result(session, "honest");
			assert.equal(done.verdict?.status, "passed");
			assert.deepEqual(done.verdict?.evidence, [{ kind: "note", text: "ran it" }]);
			assert.deepEqual(done.check, { outcome: "verified" });

			const text = await reported(session, "honest");
			assert.match(text, /<agent_result name="honest" state="done">/);
			assert.match(text, /check: verified \(verdict passed\)/);
		} finally {
			await session.close();
		}
	});

	it("calls a verdict contradicted when it claims files the branch did not change, and lists unreported ones", async () => {
		const session = await open(workspace());
		try {
			const lie = `${WRITE_CHANGES}\nawait finish("passed", "two files", evidence=["ok"], changed_files=["CHANGES.md", "GHOST.md"])`;
			await spawnWriter(session, "liar", lie);
			const silent = `${WRITE_CHANGES}\nawait write("EXTRA.md", "y\\n")\n${FINISH_PASSED}`;
			await spawnWriter(session, "silent", silent);

			const liar = await result(session, "liar");
			assert.deepEqual(liar.check, { outcome: "contradicted", unobserved: ["GHOST.md"] });
			assert.match(
				await reported(session, "liar"),
				/check: contradicted \(verdict passed\)\n {2}claimed but not changed: GHOST\.md/,
			);

			const quiet = await result(session, "silent");
			assert.deepEqual(quiet.check, { outcome: "verified", unreported: ["EXTRA.md"] });
			assert.match(await reported(session, "silent"), /changed but not claimed: EXTRA\.md/);
		} finally {
			await session.close();
		}
	});

	it("calls a child that never called finish unverified, and keeps the last verdict when it finishes twice", async () => {
		const session = await open(workspace());
		try {
			await spawnWriter(session, "quiet", WRITE_CHANGES);
			const quiet = await result(session, "quiet");
			assert.equal(quiet.verdict, undefined);
			assert.deepEqual(quiet.check, { outcome: "unverified", reason: "it ended without calling finish(...)" });
			assert.match(
				await reported(session, "quiet"),
				/check: unverified, it ended without calling finish\(\.\.\.\)\n/,
			);

			const second = `${WRITE_CHANGES}\nawait finish("failed", "first try")\n${FINISH_PASSED}`;
			await spawnWriter(session, "twice", second);
			const twice = await result(session, "twice");
			assert.equal(twice.verdict?.status, "passed");
			assert.equal(twice.check?.outcome, "verified");
		} finally {
			await session.close();
		}
	});
});

describe("brief", () => {
	it("tells a review child its checkout is compared, and a child in a shared folder that its claims stay unverified", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await cell(session.root, `await spawn("looker", ${task(FINISH_PASSED)}, mode="review")`);
			const review = await briefOf(session, "looker");
			assert.match(review, /compares your claims with what changed in your checkout/);
			assert.doesNotMatch(review, /branch/);
		} finally {
			await session.close();
		}
		const plain = join(dirname(where.repo), "plain");
		mkdirSync(plain);
		const app = openApp(where.home, true);
		const shared = await openSession(app, createSession(app.paths.sessions, plain), {}, context);
		try {
			await cell(shared.root, `await spawn("sharer", ${task(FINISH_PASSED)}, mode="write")`);
			assert.equal((await records(shared)).sharer?.worktree.kind, "shared");
			const brief = await briefOf(shared, "sharer");
			assert.match(brief, /cannot see which files you changed/);
			assert.doesNotMatch(brief, /branch/);
		} finally {
			await shared.close();
		}
	});
});

describe("host checks", () => {
	it("run a command in the child's worktree, and report the exit code and output of one that fails", async () => {
		const session = await open(workspace());
		try {
			const checks = `checks=[{"run": "test -f CHANGES.md && echo found"}, {"run": "echo broken >&2; exit 3"}, {"run": "exit 1", "expect": "fail"}, {"run": "echo hello", "expect": {"stdout_contains": "hello"}}]`;
			await spawnWriter(session, "checked", `${WRITE_CHANGES}\n${FINISH_PASSED}`, checks);
			const done = await result(session, "checked");
			assert.equal(done.check?.outcome, "checks_failed", "a failed check wins over a verified verdict");
			const [found, broken, expectedFail, hello] = done.check?.checks ?? [];
			assert.deepEqual(found, {
				check: "run `test -f CHANGES.md && echo found` (expect exit 0)",
				passed: true,
				evidence: "exit 0",
			});
			assert.equal(broken?.passed, false);
			assert.match(broken?.evidence ?? "", /^exit 3, expected 0; last output:\nbroken$/);
			assert.equal(expectedFail?.passed, true);
			assert.equal(hello?.passed, true);

			const text = await reported(session, "checked");
			assert.match(text, /check: checks failed \(verdict passed; 3 checks passed\)/);
			assert.match(text, /failed run `echo broken >&2; exit 3` \(expect exit 0\): exit 3, expected 0/);
		} finally {
			await session.close();
		}
	});

	it("searches all of a check's output, masks what it shows, and judges a command that leaves a process by its exit", async () => {
		const session = await open(workspace());
		try {
			const key = ["sk-ant-", "api03-", "FAKE0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R"].join("");
			const checks = `checks=[{"run": "echo marker; yes filler | head -n 20000", "expect": {"stdout_contains": "marker"}}, {"run": "echo ${key}; exit 1"}, {"run": "sleep 30 & echo up", "timeout_s": 5}]`;
			await spawnWriter(session, "noisy", `${WRITE_CHANGES}\n${FINISH_PASSED}`, checks);
			const done = await result(session, "noisy");
			const [early, leaky, lingering] = done.check?.checks ?? [];
			assert.equal(early?.passed, true, "text printed before 64 KB of filler is still found");
			assert.equal(leaky?.passed, false);
			assert.match(leaky?.evidence ?? "", /last output:\n\[REDACTED:anthropic_key\]$/);
			assert.deepEqual([lingering?.passed, lingering?.evidence], [true, "exit 0"]);
			assert.doesNotMatch(await reported(session, "noisy"), new RegExp(key));
		} finally {
			await session.close();
		}
	});

	it("passes when every command meets its expectation, and fails one that times out", async () => {
		const session = await open(workspace());
		try {
			await spawnWriter(
				session,
				"green",
				`${WRITE_CHANGES}\n${FINISH_PASSED}`,
				'checks=[{"files_exist": ["CHANGES.md"]}]',
			);
			const [exists] = (await result(session, "green")).check?.checks ?? [];
			assert.equal(exists?.evidence, "all exist");

			await spawnWriter(
				session,
				"missing",
				`${WRITE_CHANGES}\n${FINISH_PASSED}`,
				'checks=[{"files_exist": ["nope.txt"]}]',
			);
			const missing = await result(session, "missing");
			assert.equal(missing.check?.outcome, "checks_failed");
			const [lacks] = missing.check?.checks ?? [];
			assert.equal(lacks?.evidence, "missing: nope.txt");

			await spawnWriter(
				session,
				"slow",
				FINISH_PASSED.replace("CHANGES.md", "NONE.md"),
				'checks=[{"run": "sleep 5", "timeout_s": 0.2}]',
			);
			const slow = await result(session, "slow");
			const [late] = slow.check?.checks ?? [];
			assert.equal(late?.evidence, "timed out after 0.2s");
		} finally {
			await session.close();
		}
	});

	it("fail changed_files_within and no_new_dependencies on files outside the globs and on a changed manifest", async () => {
		const session = await open(workspace());
		try {
			const code = `${WRITE_CHANGES}\nawait write("package.json", "{}\\n")\n${FINISH_PASSED}`;
			await spawnWriter(
				session,
				"scoped",
				code,
				'checks=[{"changed_files_within": ["src/**", "*.md"]}, {"no_new_dependencies": True}]',
			);
			const scoped = await result(session, "scoped");
			assert.equal(scoped.check?.outcome, "checks_failed");
			const [within, deps] = scoped.check?.checks ?? [];
			assert.deepEqual(within, {
				check: "changed_files_within src/**, *.md",
				passed: false,
				evidence: "outside: package.json",
			});
			assert.deepEqual(deps, { check: "no_new_dependencies", passed: false, evidence: "changed: package.json" });

			await spawnWriter(
				session,
				"inside",
				`${WRITE_CHANGES}\n${FINISH_PASSED}`,
				'checks=[{"changed_files_within": ["*.md"]}, {"no_new_dependencies": True}]',
			);
			const inside = await result(session, "inside");
			assert.equal(inside.check?.outcome, "verified");
			assert.equal(
				inside.check?.checks?.every((each) => each.passed),
				true,
			);
		} finally {
			await session.close();
		}
	});

	it("refuses a malformed check at spawn, before any child starts", async () => {
		const session = await open(workspace());
		try {
			const bad = [
				'[{"run": "true", "timeout_ms": 5}]',
				'[{"run": "  "}]',
				'[{"changed_files_within": []}]',
				'[{"no_new_dependencies": False}]',
				'[{"files_exist": ["/etc/passwd"]}]',
				'[{"files_exist": ["../outside"]}]',
				'[{"name": "tests"}]',
			];
			for (const [index, checks] of bad.entries()) {
				const out = await spawnWriter(session, `bad-${index}`, WRITE_CHANGES, `checks=${checks}`);
				assert.match(out, /^error: /, checks);
			}
			assert.deepEqual(await records(session), {}, "no child was recorded");
		} finally {
			await session.close();
		}
	});
});

describe("retries after failed checks", () => {
	/** How many results the parent got about child `name`. */
	async function resultsFor(session: MakoraSession, name: string): Promise<number> {
		await session.root.waitForIdle(context);
		const page = await session.root.entries({}, 200, undefined, context);
		return page.items.filter(
			(entry) => entry.kind === AGENT_RESULT_ENTRY && (entry.data as AgentResultData).name === name,
		).length;
	}

	it("run a child whose checks failed again with the failures, and report it once, verified on attempt 2", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const counter = join(dirname(where.repo), "runs");
			const command = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; test $n -ge 1`;
			await spawnWriter(
				session,
				"retried",
				`${WRITE_CHANGES}\n${FINISH_PASSED}`,
				`checks=[{"run": ${JSON.stringify(command)}}], retry=2`,
			);
			const done = await result(session, "retried");
			assert.equal(done.check?.outcome, "verified");
			assert.equal(done.check?.attempts, 2);
			assert.equal(done.verdict?.summary, "fixed what the checks showed");
			assert.match(await reported(session, "retried"), /check: verified on attempt 2/);
			assert.equal(await resultsFor(session, "retried"), 1);
			// The child read the failures as a message from makora.
			const record = (await records(session)).retried!;
			const child = (await session.harness.conversation(record.conversationId, context))!;
			const told = (await child.entries({}, 200, undefined, context)).items.flatMap((entry) =>
				entry.kind === AGENT_MESSAGE_ENTRY ? [entry.data as AgentMessageData] : [],
			);
			assert.equal(told.length, 1);
			assert.equal(told[0]!.from, "makora");
			assert.match(told[0]!.text, /^<checks_failed attempt="1" of="3">/);
			assert.match(told[0]!.text, /exit 1, expected 0/);
		} finally {
			await session.close();
		}
	});

	it("report checks_failed with the attempt count once the retries are spent", async () => {
		const session = await open(workspace());
		try {
			await spawnWriter(
				session,
				"stubborn",
				`${WRITE_CHANGES}\n${FINISH_PASSED}`,
				'checks=[{"run": "exit 1"}], retry=1',
			);
			const done = await result(session, "stubborn");
			assert.equal(done.check?.outcome, "checks_failed");
			assert.equal(done.check?.attempts, 2);
			assert.match(await reported(session, "stubborn"), /check: checks failed after 2 attempts/);
			assert.equal(await resultsFor(session, "stubborn"), 1);
		} finally {
			await session.close();
		}
	});

	it("say on which attempt a retried child was stopped, by its time limit or by its parent", async () => {
		const session = await open(workspace());
		try {
			const checks = 'checks=[{"run": "echo dawdle; exit 1"}], retry=2';
			const work = `${WRITE_CHANGES}\n${FINISH_PASSED}`;
			await spawnWriter(session, "dawdler", work, `${checks}, budget={"minutes": 0.1}`);
			await spawnWriter(session, "halted", work, checks);
			await stateWhen(session, "halted", (state, runtime) => state.kind === "running" && runtime.attempt === 2);
			await cell(session.root, 'await stop("halted")');
			for (const [name, reason] of [
				["dawdler", "time"],
				["halted", "user"],
			] as const) {
				const state = await stateWhen(session, name, (each) => each.kind === "stopped");
				assert.deepEqual(state.kind === "stopped" ? [state.reason, state.attempts] : state, [reason, 2]);
				assert.match(agentResultText(name, state), /\(attempt 2, after its checks failed\)/);
			}
		} finally {
			await session.close();
		}
	});

	it("do not retry a child whose usd budget is spent, and say why", async () => {
		const session = await open(workspace());
		try {
			// A task with no script: the fake model answers at once, with no tool round for the cost limit to look at, so
			// the run ends normally, past its budget of $0.
			await cell(
				session.root,
				'await spawn("spent", "say hello", mode="write", checks=[{"run": "exit 1"}], retry=1, budget={"usd": 0})',
			);
			const done = await result(session, "spent");
			assert.equal(done.check?.outcome, "checks_failed");
			assert.equal(done.check?.attempts, undefined);
			assert.match(done.check?.reason ?? "", /^not retried: it spent \$\d+\.\d{4} of its \$0 budget$/);
			assert.match(await reported(session, "spent"), /check: checks failed; not retried: it spent/);
		} finally {
			await session.close();
		}
	});

	it("refuse retry without checks at spawn, and never retry a stopped child", async () => {
		const session = await open(workspace());
		try {
			const refused = await spawnWriter(session, "unchecked", FINISH_PASSED, "retry=1");
			assert.match(refused, /error: retry needs checks/);

			await spawnWriter(
				session,
				"sleepy",
				'print((await bash("sleep 10")).output)',
				'checks=[{"run": "exit 1"}], retry=2, budget={"minutes": 0.01}',
			);
			const deadline = Date.now() + 60_000;
			let state = (await records(session)).sleepy?.state;
			while (state?.kind !== "stopped") {
				if (Date.now() > deadline) throw new Error(`sleepy is ${JSON.stringify(state)}`);
				await sleep(20);
				state = (await records(session)).sleepy?.state;
			}
			assert.equal(state.reason, "time");
			assert.equal(await resultsFor(session, "sleepy"), 1);
		} finally {
			await session.close();
		}
	});
});

describe("todos of a subagent", () => {
	it("seeds the child's list at spawn, and its record and result say 1/2 done with the open item", async () => {
		const session = await open(workspace());
		try {
			const refused = await spawnWriter(session, "vague", FINISH_PASSED, 'todos=[{"text": "a", "done_when": ""}]');
			assert.match(refused, /error: .*a todo needs done_when/);
			assert.equal((await records(session)).vague, undefined, "the refused spawn created no child");

			const code = `print(todos.list())\nawait todos.start("t1")\nawait todos.done("t1", "README.md has it")\n${WRITE_CHANGES}\n${FINISH_PASSED}`;
			const seeds =
				'[{"text": "write it", "done_when": "README.md has it"}, {"text": "test it", "done_when": "a test passes"}]';
			await spawnWriter(session, "lister", code, `todos=${seeds}`);
			assert.match(await briefOf(session, "lister"), /main set your todo list \(2 items/);
			const done = await result(session, "lister");
			const progress = { done: 1, total: 2, unfinished: ["t2 open: test it"] };
			assert.deepEqual(done.todos, progress);
			assert.deepEqual((await records(session)).lister?.todos, progress);
			assert.match(await reported(session, "lister"), /todos 1\/2 done; t2 open: test it\n/);
		} finally {
			await session.close();
		}
	});
});
