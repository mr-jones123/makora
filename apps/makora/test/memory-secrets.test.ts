import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { memoryPath, openMemory } from "../src/memory/store.ts";
import { renderWiki, wikiData } from "../src/memory/wiki.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

// Split so this file never holds a whole key.
const KEY = ["sk-ant-", "api03-", "FAKE0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R"].join("");
const MASKED = "[REDACTED:anthropic_key]";

/** A git repository and a fake makora home in a temp folder. */
function workspace(): { root: string; repo: string; home: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-memory-secrets-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	writeSettings(join(root, "home"));
	return { root, repo, home: join(root, "home") };
}

/** Whether `key` is anywhere in the memory database's files, the WAL included. */
function onDisk(file: string, key: string): boolean {
	return [file, `${file}-wal`].some((path) => existsSync(path) && readFileSync(path).includes(key));
}

describe("secrets in memory", () => {
	it("masks a key in a session's turns and in a saved claim, and still finds the quote", async () => {
		const place = workspace();
		const app = openApp(place.home, true);
		const session = await openSession(app, createSession(app.paths.sessions, place.repo), {}, context);
		await (await session.submit(session.root, `The deploy key is ${KEY} for now.`, context))?.wait(context);
		const save = [
			"```python",
			`await memory.save('The deploy key is ${KEY}.', kind='fact', subject='Deploy ${KEY}',`,
			`    quote='The deploy key is ${KEY}', said_by_user=True)`,
			"```",
		].join("\n");
		await (await session.submit(session.root, save, context))?.wait(context);
		await session.close();
		const file = memoryPath(place.home);
		const store = openMemory(file);
		try {
			const texts = store.db.prepare("SELECT text FROM episodes").all() as { text: string }[];
			assert.ok(texts.some((row) => row.text.includes(`The deploy key is ${MASKED}`)));
			const claim = store.db
				.prepare("SELECT c.statement, s.title FROM claims c JOIN subjects s ON s.id = c.subject")
				.get() as {
				statement: string;
				title: string;
			};
			assert.deepEqual({ ...claim }, { statement: `The deploy key is ${MASKED}.`, title: `Deploy ${MASKED}` });
			const evidence = store.db.prepare("SELECT quote, episode FROM evidence").get() as {
				quote: string;
				episode: number | null;
			};
			assert.equal(evidence.quote, `The deploy key is ${MASKED}`);
			assert.notEqual(evidence.episode, null, "the masked quote is found in the masked turn");
		} finally {
			store.close();
		}
		assert.equal(onDisk(file, KEY), false);
		rmSync(place.root, { recursive: true, force: true });
	});

	it("masks what a store kept from before, keeps search consistent, and runs again only for new rules", () => {
		const place = workspace();
		const file = memoryPath(place.home);
		const old = openMemory(file);
		old.db.exec(`INSERT INTO projects VALUES ('p', 'demo');
			INSERT INTO sessions (id, project, title, cwd, created_at, updated_at) VALUES ('s1', 'p', 'Key ${KEY}', '/r', 0, 0);
			INSERT INTO episodes (id, session, conversation, entry, role, text, hash) VALUES (1, 's1', 'c', 'e1', 'user', 'use ${KEY} here', 'h');
			INSERT INTO subjects (id, project, key, title) VALUES (1, 'p', 'k', 'About ${KEY}');
			INSERT INTO claims (id, project, subject, kind, statement, status, origin, source, created_at, updated_at)
				VALUES (1, 'p', 1, 'fact', 'The key is ${KEY}.', 'proposed', 'agent', 'observed', 0, 0);
			INSERT INTO claim_versions (id, claim, statement, status, valid_from, recorded_at, prompt_version) VALUES (1, 1, 'The key is ${KEY}.', 'proposed', 0, 0, 't');
			INSERT INTO evidence (version, episode, quote, polarity) VALUES (1, 1, 'use ${KEY}', 'supports');
			DELETE FROM meta WHERE key = 'masked'`);
		old.close();
		const store = openMemory(file);
		try {
			const values = [
				"SELECT title AS v FROM sessions",
				"SELECT text AS v FROM episodes",
				"SELECT title AS v FROM subjects",
				"SELECT statement AS v FROM claims",
				"SELECT statement AS v FROM claim_versions",
				"SELECT quote AS v FROM evidence",
			].map((sql) => (store.db.prepare(sql).get() as { v: string }).v);
			assert.ok(
				values.every((value) => value.includes(MASKED) && !value.includes(KEY)),
				values.join(" | "),
			);
			const fts = (sql: string) => (store.db.prepare(sql).all() as unknown[]).length;
			assert.equal(fts("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'REDACTED'"), 1);
			assert.equal(fts(`SELECT rowid FROM claims_fts WHERE claims_fts MATCH '"${KEY.slice(0, 6)}"'`), 0);
			// A row written raw now is not masked again until the rules change: the pass runs once per rules.
			store.db.prepare("UPDATE subjects SET title = ?").run(`Again ${KEY}`);
		} finally {
			store.close();
		}
		const again = openMemory(file);
		try {
			assert.equal(
				(again.db.prepare("SELECT title FROM subjects").get() as { title: string }).title,
				`Again ${KEY}`,
			);
			again.db.prepare("UPDATE subjects SET title = 'About it'").run();
		} finally {
			again.close();
		}
		assert.equal(onDisk(file, KEY), false);
		rmSync(place.root, { recursive: true, force: true });
	});

	it("renders no raw secret into the wiki, even from a row written raw", () => {
		const store = openMemory(":memory:");
		store.db.exec(`INSERT INTO projects VALUES ('p', 'demo');
			INSERT INTO sessions (id, project, title, cwd, created_at, updated_at) VALUES ('s1', 'p', 'Key ${KEY}', '/r', 0, 0);
			INSERT INTO subjects (id, project, key, title) VALUES (1, 'p', 'k', 'About keys');
			INSERT INTO claims (id, project, subject, kind, statement, status, origin, source, session, created_at, updated_at)
				VALUES (1, 'p', 1, 'fact', 'The key is ${KEY}.', 'proposed', 'agent', 'observed', 's1', 0, 0);
			INSERT INTO claim_versions (id, claim, statement, status, valid_from, recorded_at, prompt_version) VALUES (1, 1, 'The key is ${KEY}.', 'proposed', 0, 0, 't')`);
		const pages = [...renderWiki(wikiData(store), "makora").values()].join("\n");
		store.close();
		assert.ok(pages.includes(MASKED));
		assert.equal(pages.includes(KEY), false);
	});
});
