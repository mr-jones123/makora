import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type MakoraApp, openApp } from "../src/app.ts";
import { saveClaim } from "../src/memory/save.ts";
import { type MemoryStore, memoryPath, openMemory, selectClaims } from "../src/memory/store.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

/** A git repository with one commit, and a fake makora home. */
function workspace(): { root: string; repo: string; head: string; app: MakoraApp } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-save-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	writeFileSync(join(repo, "cache.ts"), "export const CACHE = '~/.cache/demo';\n");
	git("add", ".");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
	writeSettings(join(root, "home"));
	return { root, repo, head: git("rev-parse", "HEAD"), app: openApp(join(root, "home"), true) };
}

async function ask(session: MakoraSession, text: string): Promise<void> {
	await (await session.submit(session.root, text, context))?.wait(context);
}

function cell(...lines: string[]): string {
	return ["```python", ...lines, "```"].join("\n");
}

describe("memory.save in a cell", () => {
	let place: ReturnType<typeof workspace>;
	let store: MemoryStore;
	before(async () => {
		place = workspace();
		const session = await openSession(place.app, createSession(place.app.paths.sessions, place.repo), {}, context);
		await ask(session, "We keep the cache in ~/.cache/demo and never in the repo.");
		await ask(
			session,
			cell(
				"await memory.save('The cache lives in ~/.cache/demo, never in the repo.', kind='decision', subject='Cache',",
				"    quote='We keep the cache in ~/.cache/demo', files=['./cache.ts'], said_by_user=True)",
				"await memory.save('Commit messages stay short.', kind='preference', scope='global', user_asked=True,",
				"    quote='words nobody said')",
			),
		);
		await session.close();
		store = openMemory(memoryPath(place.app.paths.home));
	});
	after(() => {
		store.close();
		rmSync(place.root, { recursive: true, force: true });
	});

	it("saves an agent's claim as proposed, with the user's quote found in the user's turn and its file anchored at HEAD", () => {
		const [claim] = selectClaims(store.db, "c.kind = 'decision'");
		assert.ok(claim !== undefined);
		assert.equal(claim.statement, "The cache lives in ~/.cache/demo, never in the repo.");
		assert.deepEqual(
			[claim.status, claim.origin, claim.source, claim.subjectTitle],
			["proposed", "agent", "user", "Cache"],
		);
		const evidence = store.db
			.prepare(
				`SELECT e.role, e.text FROM evidence ev JOIN claim_versions v ON v.id = ev.version JOIN episodes e ON e.id = ev.episode
				WHERE v.claim = ?`,
			)
			.get(claim.id) as { role: string; text: string };
		assert.deepEqual(
			{ ...evidence },
			{ role: "user", text: "We keep the cache in ~/.cache/demo and never in the repo." },
		);
		const anchors = store.db.prepare('SELECT path, "commit" FROM anchors WHERE claim = ?').all(claim.id);
		assert.deepEqual(
			anchors.map((row) => ({ ...row })),
			[{ path: "cache.ts", commit: place.head }],
		);
	});

	it("confirms a claim the user asked for, global, and keeps a quote it cannot find as missing", () => {
		const [claim] = selectClaims(store.db, "c.kind = 'preference'");
		assert.ok(claim !== undefined);
		assert.deepEqual([claim.status, claim.origin, claim.source, claim.project], ["confirmed", "user", "user", null]);
		assert.equal(claim.subjectTitle, "Preferences");
		const evidence = store.db
			.prepare(
				"SELECT ev.episode, ev.quote FROM evidence ev JOIN claim_versions v ON v.id = ev.version WHERE v.claim = ?",
			)
			.all(claim.id);
		assert.deepEqual(
			evidence.map((row) => ({ ...row })),
			[{ episode: null, quote: "words nobody said" }],
		);
	});

	it("copies the session's turns in at close, past the last save", () => {
		const turns = store.db.prepare("SELECT role, text FROM episodes WHERE role = 'user' ORDER BY id").all() as {
			text: string;
		}[];
		assert.equal(turns.length, 2);
		assert.match(turns[1]!.text, /memory\.save/);
		// The cell's result comes after its saves returned, so only the copy at close holds it.
		const results = store.db.prepare("SELECT text FROM episodes WHERE role = 'tool'").all() as { text: string }[];
		assert.ok(results.some((row) => row.text.startsWith("← python")));
	});
});

describe("saving without a session", () => {
	it("saves the claim with its quote missing, and anchors its file at an empty commit outside git", () => {
		const store = openMemory(":memory:");
		store.db.exec("INSERT INTO projects VALUES ('p', 'demo')");
		const saved = saveClaim(
			store,
			{
				statement: "Builds run on Linux.",
				kind: "fact",
				subject: undefined,
				scope: "project",
				quote: "on Linux",
				files: ["build.mjs"],
				saidByUser: false,
				userAsked: false,
			},
			{ project: "p", session: undefined, commit: "", now: 5 },
		);
		assert.deepEqual(saved, { id: saved.id, status: "proposed", subject: "Facts", evidence: "missing" });
		const [claim] = selectClaims(store.db, "c.id = ?", saved.id);
		assert.deepEqual([claim!.origin, claim!.source, claim!.session], ["agent", "observed", null]);
		assert.deepEqual(
			store.db
				.prepare('SELECT "commit" FROM anchors')
				.all()
				.map((row) => ({ ...row })),
			[{ commit: "" }],
		);
		store.close();
	});
});
