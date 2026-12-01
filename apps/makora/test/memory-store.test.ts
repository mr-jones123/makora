import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { ingestSession } from "../src/memory/ingest.ts";
import { projectOf } from "../src/memory/project.ts";
import { memoryPath, openMemory, SCHEMA_VERSION } from "../src/memory/store.ts";
import { openSession } from "../src/session.ts";
import { createSession, listSessions } from "../src/sessions.ts";

describe("episodes", () => {
	it("keeps the turns of two sessions whose conversations and entries are numbered alike", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-store-")));
		const repo = join(root, "repo");
		mkdirSync(repo);
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const app = openApp(join(root, "home"), true);
		for (const text of ["The first session's message.", "The second session's message."]) {
			const session = await openSession(app, createSession(app.paths.sessions, repo), {}, BACKGROUND_CONTEXT);
			await (await session.submit(session.root, text, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT);
			await session.close();
		}
		const store = openMemory(memoryPath(app.paths.home));
		const project = await projectOf(repo);
		for (const meta of listSessions(app.paths.sessions))
			await ingestSession(store, app.paths.sessions, meta, project);
		const rows = store.db
			.prepare("SELECT session, count(*) AS turns FROM episodes WHERE role = 'user' GROUP BY session")
			.all() as { session: string; turns: number }[];
		assert.equal(rows.length, 2);
		assert.ok(rows.every((row) => row.turns === 1));
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
});

describe("the schema version", () => {
	it("is recorded in a new store, which keeps its rows when opened again", () => {
		const root = mkdtempSync(join(tmpdir(), "makora-store-"));
		const file = join(root, "memory.sqlite");
		const store = openMemory(file);
		store.db.exec("INSERT INTO projects VALUES ('p', 'demo')");
		store.close();
		const again = openMemory(file);
		assert.equal(
			(again.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value,
			SCHEMA_VERSION,
		);
		assert.equal((again.db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n, 1);
		again.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("recreates a store written by another version, empty", () => {
		const root = mkdtempSync(join(tmpdir(), "makora-store-"));
		const file = join(root, "memory.sqlite");
		// A store from before schema versions: episodes unique on (conversation, entry) alone, and no `schema` key.
		const old = new DatabaseSync(file);
		old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
			CREATE TABLE episodes (id INTEGER PRIMARY KEY, session TEXT, conversation TEXT, entry TEXT, role TEXT, text TEXT, hash TEXT, UNIQUE (conversation, entry));
			CREATE VIRTUAL TABLE episodes_fts USING fts5 (text, content = 'episodes', content_rowid = 'id');
			INSERT INTO projects VALUES ('p', 'demo');`);
		old.close();
		const store = openMemory(file);
		assert.equal((store.db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n, 0);
		const columns = store.db.prepare("SELECT name FROM pragma_table_info('claims')").all() as { name: string }[];
		assert.ok(columns.some((column) => column.name === "merged_into"));
		store.db.exec(`INSERT INTO projects VALUES ('p', 'demo');
			INSERT INTO sessions (id, project, cwd, created_at, updated_at) VALUES ('a', 'p', '/r', 1, 1), ('b', 'p', '/r', 1, 1);
			INSERT INTO episodes (session, conversation, entry, role, text, hash) VALUES ('a', '1', '1', 'user', 'x', 'h'), ('b', '1', '1', 'user', 'y', 'h')`);
		assert.equal((store.db.prepare("SELECT count(*) AS n FROM episodes").get() as { n: number }).n, 2);
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
});
