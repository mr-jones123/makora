import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { CELL_DONE_ENTRY, type CellDoneData, type CellRecord, CellsDoc } from "../src/repl/cells.ts";
import { pythonDetails } from "../src/repl/details.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession, type SessionMeta } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";

const context = BACKGROUND_CONTEXT;

type Workspace = { readonly home: string; readonly repo: string };

/** A temp makora home whose cells detach after one second, and a git repository with one commit. */
function workspace(): Workspace {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-cells-")));
	const where = { home: join(root, "home"), repo: join(root, "repo") };
	mkdirSync(where.home);
	mkdirSync(where.repo);
	writeFileSync(join(where.home, "settings.json"), JSON.stringify({ detachAfterSeconds: 1 }));
	writeFileSync(join(where.repo, "notes.txt"), "alpha\n");
	git(where.repo, ["init", "-q", "-b", "main"]);
	git(where.repo, ["add", "notes.txt"]);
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

/** Run `code` as the root's next turn (the fake model runs a fenced python block); its python result's text. */
async function turn(session: MakoraSession, code: string): Promise<{ text: string; detached: boolean; ms: number }> {
	const started = Date.now();
	const before = (await entries(session.root)).length;
	const settled = await (
		await session.root.submit({ type: "input", content: `\`\`\`python\n${code}\n\`\`\`` }, context)
	).wait(context);
	assert.equal(settled.status, "done");
	const added = (await entries(session.root)).slice(before);
	for (const entry of added) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "python") {
			const details = pythonDetails(message.details);
			return { text: messageText(message), detached: details?.detached === true, ms: Date.now() - started };
		}
	}
	throw new Error("no python result");
}

async function entries(conversation: Conversation): Promise<readonly EntryRecord[]> {
	return (await conversation.entries({ order: "ascending" }, 500, undefined, context)).items;
}

/** The `<cell_done>` entries of `conversation`, oldest first, once there are `count` of them. */
async function cellDones(conversation: Conversation, count = 1): Promise<CellDoneData[]> {
	const deadline = Date.now() + 30_000;
	for (;;) {
		const found = (await entries(conversation)).flatMap((entry) =>
			entry.kind === CELL_DONE_ENTRY ? [entry.data as CellDoneData] : [],
		);
		if (found.length >= count) return found;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} <cell_done>`);
		await sleep(50);
	}
}

describe("detached cells", () => {
	it("return a cell that ends within the delay as before, not detached", async () => {
		const { session } = await open(workspace());
		try {
			const result = await turn(session, 'x = 41\nprint(await read("notes.txt"))\nx + 1');
			assert.equal(result.detached, false);
			assert.match(result.text, /alpha/);
			assert.match(result.text, /Out: 42/);
			assert.deepEqual(session.cells.running(session.root.id), []);
		} finally {
			await session.close();
		}
	});

	it("detach a cell still running after the delay; its end arrives once as <cell_done> with its output", async () => {
		const { session } = await open(workspace());
		try {
			const result = await turn(session, 'import asyncio\nprint("early")\nawait asyncio.sleep(3)\nprint("late")');
			assert.equal(result.detached, true);
			assert.ok(result.ms < 6_000, `the turn took ${result.ms} ms`);
			assert.match(result.text, /Cell 1 was still running after 1 s/);
			assert.match(result.text, /early/);
			const [done] = await cellDones(session.root);
			assert.equal(done?.status, "ok");
			assert.match(done?.output ?? "", /late/);
			await sleep(500);
			assert.equal((await cellDones(session.root)).length, 1);
			assert.deepEqual(session.cells.running(session.root.id), []);
		} finally {
			await session.close();
		}
	});

	it("answer a detached cell's read, write, edit and bash through the session, and list them", async () => {
		const where = workspace();
		const { session } = await open(where);
		try {
			const code = [
				"import asyncio",
				"await asyncio.sleep(1.5)",
				'await write("out.txt", "one\\n")',
				'await edit("out.txt", "one", "two")',
				'text = await read("out.txt")',
				'r = await bash("echo shell-ok")',
				"print(text.strip(), r.output.strip())",
			].join("\n");
			assert.equal((await turn(session, code)).detached, true);
			const [done] = await cellDones(session.root);
			assert.equal(done?.status, "ok", done?.output);
			assert.match(done?.output ?? "", /two shell-ok/);
			assert.equal(readFileSync(join(where.repo, "out.txt"), "utf8"), "two\n");
			assert.deepEqual(
				(done?.calls ?? []).map((call) => [call.name, call.isError]),
				[
					["write", false],
					["edit", false],
					["read", false],
					["bash", false],
				],
			);
		} finally {
			await session.close();
		}
	});

	it("run a detached cell's llm() on the session's models", async () => {
		const { session } = await open(workspace());
		try {
			const code = 'import asyncio\nawait asyncio.sleep(1.5)\nprint(await llm("say hi"))';
			assert.equal((await turn(session, code)).detached, true);
			const [done] = await cellDones(session.root);
			assert.equal(done?.status, "ok", done?.output);
			assert.match(done?.output ?? "", /Fake model here/);
		} finally {
			await session.close();
		}
	});

	it("refuse agents and memory in a detached cell, naming the call", async () => {
		const { session } = await open(workspace());
		try {
			const code = [
				"import asyncio",
				"await asyncio.sleep(1.5)",
				"for call in (lambda: spawn('helper', 'x'), lambda: memory.search('x')):",
				"    try:",
				"        await call()",
				"    except HostError as error:",
				"        print('refused:', error)",
			].join("\n");
			assert.equal((await turn(session, code)).detached, true);
			const [done] = await cellDones(session.root);
			assert.match(done?.output ?? "", /refused: spawn\(\) is not available in a detached cell/);
			assert.match(done?.output ?? "", /refused: memory is not available in a detached cell/);
		} finally {
			await session.close();
		}
	});

	it("refuse a new cell at once while one is detached, and keep the detached cell's variables after it ends", async () => {
		const { session } = await open(workspace());
		try {
			assert.equal((await turn(session, "import asyncio\nawait asyncio.sleep(3)\nkept = 'yes'")).detached, true);
			const busy = await turn(session, "print('second')");
			assert.match(busy.text, /Cell 1 is still running in the background \(detached\)/);
			assert.ok(busy.ms < 3_000, `the refusal took ${busy.ms} ms`);
			await cellDones(session.root);
			const after = await turn(session, "kept");
			assert.match(after.text, /Out: 'yes'/);
		} finally {
			await session.close();
		}
	});

	it("report a cell a previous process left detached as lost, once", async () => {
		const where = workspace();
		const first = await open(where);
		const record: CellRecord = {
			id: "cell-9",
			cell: 9,
			conversationId: first.session.root.id,
			code: "await long_task()",
			startedAt: Date.now(),
			state: { kind: "detached" },
		};
		await first.session.harness.commit(async (tx) => {
			(await tx.doc(CellsDoc)).cells[`${record.conversationId}:${record.id}`] = record;
		}, context);
		await first.session.close();
		const second = await open(where, first.meta);
		try {
			const [lost] = await cellDones(second.session.root);
			assert.equal(lost?.status, "lost");
			assert.equal(lost?.cell, 9);
		} finally {
			await second.session.close();
		}
		const third = await open(where, first.meta);
		try {
			await sleep(300);
			assert.equal((await cellDones(third.session.root)).length, 1);
		} finally {
			await third.session.close();
		}
	});
});
