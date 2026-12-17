import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type MakoraApp, openApp } from "../src/app.ts";
import { sessionPointers } from "../src/memory/pointers.ts";
import { projectOf } from "../src/memory/project.ts";
import { saveClaim } from "../src/memory/save.ts";
import { memoryPath, openMemory } from "../src/memory/store.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

/** A repository, and a memory holding one claim about its cache.ts. */
async function place(): Promise<{ root: string; repo: string; app: MakoraApp; claim: number }> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-pointers-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	writeSettings(join(root, "home"));
	const app = openApp(join(root, "home"), true);
	const project = await projectOf(repo);
	const store = openMemory(memoryPath(app.paths.home));
	store.db.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").run(project.id, project.name);
	const claim = saveClaim(
		store,
		{
			statement: "The cache lives in ~/.cache/demo.",
			kind: "decision",
			subject: undefined,
			scope: "project",
			quote: undefined,
			files: ["cache.ts"],
			saidByUser: true,
			userAsked: false,
		},
		{ project: project.id, session: undefined, commit: "HEAD", now: 1 },
	).id;
	store.close();
	return { root, repo, app, claim };
}

/** Run `code` as one cell of the root conversation; the python result's text. */
async function cell(session: MakoraSession, code: string): Promise<string> {
	await (await session.submit(session.root, `\`\`\`python\n${code}\n\`\`\``, context))?.wait(context);
	const page = await session.root.entries({ order: "descending" }, 50, undefined, context);
	for (const entry of page.items) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult" && message.toolName === "python") return messageText(message);
	}
	throw new Error("no python cell");
}

describe("pointers to claims about changed files", () => {
	it("names a claim when a cell writes its file, once per conversation, and not for other files", async () => {
		const { root, app, claim } = await place();
		const session = await openSession(app, createSession(app.paths.sessions, join(root, "repo")), {}, context);
		const pointer = `[memory] #${claim} (decision) is about cache.ts: The cache lives in ~/.cache/demo. Check it still holds after this change.`;
		assert.ok((await cell(session, 'await write("cache.ts", "export const CACHE = 1;\\n")')).includes(pointer));
		assert.ok(!(await cell(session, 'await edit("cache.ts", "1", "2")')).includes("[memory]"), "named once");
		assert.ok(!(await cell(session, 'await write("other.ts", "x\\n")')).includes("[memory]"));
		await session.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("names a claim about two files a cell wrote once", async () => {
		const { root, repo, app, claim } = await place();
		const store = openMemory(memoryPath(app.paths.home));
		store.db.prepare(`INSERT INTO anchors (claim, path, "commit") VALUES (?, 'cache-files.ts', 'HEAD')`).run(claim);
		store.close();
		const pointers = sessionPointers(app.paths.home, () => true);
		const lines = await pointers(repo, [join(repo, "cache.ts"), join(repo, "cache-files.ts")], 1 as never);
		assert.equal(lines.length, 1);
		rmSync(root, { recursive: true, force: true });
	});

	it("names nothing with memory.recall off", async () => {
		const { root, app } = await place();
		writeSettings(app.paths.home, { memory: { recall: false } });
		const quiet = openApp(app.paths.home, true);
		const session = await openSession(quiet, createSession(quiet.paths.sessions, join(root, "repo")), {}, context);
		assert.ok(!(await cell(session, 'await write("cache.ts", "x\\n")')).includes("[memory]"));
		await session.close();
		rmSync(root, { recursive: true, force: true });
	});
});
