import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { changeTodos, setTodos, type Todo, TodosDoc, todoCounts, unfinishedLines } from "../src/todos.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

const TWO = changeTodos([], {
	kind: "set",
	items: [
		{ text: "parse the flag", doneWhen: "test/flags.test.ts passes" },
		{ text: "document it", doneWhen: "docs/flags.md names it" },
	],
});

describe("a todo list's changes", () => {
	it("numbers a set list t1, t2, ... in order, every item open", () => {
		assert.deepEqual(
			TWO.map((item) => [item.id, item.text, item.doneWhen, item.status.kind]),
			[
				["t1", "parse the flag", "test/flags.test.ts passes", "open"],
				["t2", "document it", "docs/flags.md names it", "open"],
			],
		);
	});

	it("refuses an item without done_when, and one without text", () => {
		assert.throws(
			() => changeTodos(TWO, { kind: "add", item: { text: "ship it", doneWhen: "  " } }),
			/a todo needs done_when: what shows "ship it" is done/,
		);
		assert.throws(() => changeTodos([], { kind: "set", items: [{ text: "", doneWhen: "x" }] }), /a todo needs text/);
	});

	it("refuses done without evidence and block without a reason", () => {
		assert.throws(() => changeTodos(TWO, { kind: "done", id: "t1", evidence: "" }), /done needs evidence/);
		assert.throws(() => changeTodos(TWO, { kind: "block", id: "t1", reason: " " }), /block needs a reason/);
	});

	it("keeps one item doing: starting another moves the first back to open", () => {
		const first = changeTodos(TWO, { kind: "start", id: "t1" });
		const second = changeTodos(first, { kind: "start", id: "t2" });
		assert.deepEqual(
			second.map((item) => item.status.kind),
			["open", "doing"],
		);
	});

	it("refuses an id the list does not have, naming the ones it has", () => {
		assert.throws(() => changeTodos(TWO, { kind: "start", id: "t9" }), /no todo t9; the list has t1, t2/);
	});

	it("gives an added item the next number, even after a set list was shortened", () => {
		const added = changeTodos(TWO, { kind: "add", item: { text: "release", doneWhen: "the tag exists" } });
		assert.equal(added.at(-1)?.id, "t3");
	});

	it("counts done items and lists the rest with their status", () => {
		const done = changeTodos(TWO, { kind: "done", id: "t1", evidence: "flags.test.ts: 4 passed" });
		const blocked = changeTodos(done, { kind: "block", id: "t2", reason: "no docs folder" });
		assert.deepEqual(todoCounts(blocked), { done: 1, total: 2 });
		assert.deepEqual(unfinishedLines(blocked), ["t2 blocked: no docs folder"]);
		assert.deepEqual(unfinishedLines(TWO), ["t1 open: parse the flag", "t2 open: document it"]);
	});
});

/** A session over a temp makora home and an empty folder, on the fake model that runs fenced python blocks. */
function open(): Promise<MakoraSession> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-todos-")));
	const [home, cwd] = [join(root, "home"), join(root, "work")];
	writeSettings(home);
	mkdirSync(cwd);
	const app = openApp(home, true);
	return openSession(app, createSession(app.paths.sessions, cwd), {}, context);
}

/** Run `code` as one cell of `conversation` and return its output. */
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

async function items(session: MakoraSession): Promise<readonly Todo[]> {
	return (await session.harness.snapshot(TodosDoc, session.root.id, context))?.items ?? [];
}

describe("the todos helper in a cell", () => {
	it("sets, starts and closes items in the conversation's document, and lists them", async () => {
		const session = await open();
		try {
			const output = await cell(
				session.root,
				[
					'await todos.set([{"text": "parse the flag", "done_when": "flags test passes"}, {"text": "document it", "done_when": "docs name it"}])',
					'await todos.start("t1")',
					'await todos.done("t1", "flags test: 4 passed")',
					'print([(item["id"], item["status"]["kind"]) for item in todos.list()])',
					'print("awaited", len(await todos.list()))',
				].join("\n"),
			);
			assert.match(output, /awaited 2/);
			assert.deepEqual(
				(await items(session)).map((item) => [item.id, item.status]),
				[
					["t1", { kind: "done", evidence: "flags test: 4 passed" }],
					["t2", { kind: "open" }],
				],
			);
		} finally {
			await session.close();
		}
	});

	it("refuses done without evidence and add without done_when with a HostError the cell reads", async () => {
		const session = await open();
		try {
			const output = await cell(
				session.root,
				[
					'await todos.add("parse the flag", "flags test passes")',
					'for call in (lambda: todos.done("t1", ""), lambda: todos.add("document it", "")):',
					"    try:",
					"        await call()",
					"    except HostError as error:",
					'        print("refused:", error)',
				].join("\n"),
			);
			assert.match(output, /refused: done needs evidence/);
			assert.match(output, /refused: a todo needs done_when/);
			assert.deepEqual(
				(await items(session)).map((item) => item.status.kind),
				["open"],
			);
		} finally {
			await session.close();
		}
	});

	it("sets the intent through the cell helper, and refuses empty text", async () => {
		const session = await open();
		try {
			const output = await cell(
				session.root,
				[
					'await todos.intent("  Ship the importer  ")',
					"try:",
					'    await todos.intent("   ")',
					"except HostError as error:",
					'    print("refused:", error)',
				].join("\n"),
			);
			assert.match(output, /refused: an intent needs text/);
			const doc = await session.harness.snapshot(TodosDoc, session.root.id, context);
			assert.equal(doc?.intent, "Ship the importer");
		} finally {
			await session.close();
		}
	});

	it("records who is working on a started item: session, or a subagent name it is given", async () => {
		const session = await open();
		try {
			await cell(
				session.root,
				[
					'await todos.set([{"text": "a", "done_when": "x"}, {"text": "b", "done_when": "y"}])',
					'await todos.start("t1")',
					'await todos.start("t2", by="writer")',
				].join("\n"),
			);
			assert.deepEqual(
				(await items(session)).map((item) => [item.id, item.by]),
				[
					["t1", "session"],
					["t2", "writer"],
				],
			);
		} finally {
			await session.close();
		}
	});

	it("migrates a v1 document to an empty intent", () => {
		const migrated = TodosDoc.definition.migrate?.({ items: TWO }, 1);
		assert.deepEqual(migrated, { items: TWO, intent: "" });
	});

	it("is seeded from outside a cell by setTodos inside a commit", async () => {
		const session = await open();
		try {
			await session.harness.commit(async (tx) => {
				await setTodos(tx, session.root.id, [{ text: "slice 1", doneWhen: "its test passes" }]);
			}, context);
			assert.match(await cell(session.root, 'print(todos.list()[0]["doneWhen"])'), /its test passes/);
		} finally {
			await session.close();
		}
	});
});
