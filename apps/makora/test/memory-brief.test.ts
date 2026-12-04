import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { memoryBrief } from "../src/memory/brief.ts";
import { projectOf } from "../src/memory/project.ts";
import { type SaveRequest, saveClaim } from "../src/memory/save.ts";
import { type MemoryStore, memoryPath, openMemory } from "../src/memory/store.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";

const context = BACKGROUND_CONTEXT;
const PROJECT = { id: "github.com/me/demo", name: "demo" };
const DAY = 86_400_000;
// A moment inside the 90 days of the claims saved at small times, so none of them is unused.
const NOW = 100;

/** A store holding the projects the claims below belong to. */
function memory(): MemoryStore {
	const store = openMemory(":memory:");
	store.db.exec(`INSERT INTO projects VALUES ('${PROJECT.id}', '${PROJECT.name}'), ('github.com/me/other', 'other')`);
	return store;
}

/** Save `statement` in `store` as a claim of `project`, or a global one with `scope`. */
function save(
	store: MemoryStore,
	statement: string,
	more: Partial<SaveRequest> & { project?: string; at?: number } = {},
): number {
	const { project = PROJECT.id, at = 1, ...request } = more;
	return saveClaim(
		store,
		{
			statement,
			kind: "fact",
			subject: undefined,
			scope: "project",
			quote: undefined,
			files: [],
			saidByUser: false,
			userAsked: false,
			...request,
		},
		{ project, session: undefined, commit: "", now: at },
	).id;
}

describe("the memory brief", () => {
	it("lists the project's live claims and the user's, what the user said or confirmed first, then by kind and age", () => {
		const store = memory();
		const fact = save(store, "The cache lives in ~/.cache/demo.", { at: 5 });
		const decision = save(store, "Dreams run in a detached worker.", { kind: "decision", at: 2 });
		const said = save(store, "Tests never touch the network.", { saidByUser: true, at: 1 });
		const asked = save(store, "Answers are short.", { kind: "preference", scope: "global", userAsked: true, at: 3 });
		const merged = save(store, "The cache lives in the cache folder.", { at: 6 });
		const outdated = save(store, "The cache lives in /tmp.", { at: 4 });
		const elsewhere = save(store, "Another project's rule.", { project: "github.com/me/other", at: 7 });
		store.db.prepare("UPDATE claims SET status = 'merged', merged_into = ? WHERE id = ?").run(fact, merged);
		store.db
			.prepare("UPDATE claims SET status = 'possibly-outdated', superseded_by = ? WHERE id = ?")
			.run(fact, outdated);
		const { text: brief, ids } = memoryBrief(store, PROJECT, NOW)!;
		store.close();
		const lines = brief.split("\n").filter((line) => line.startsWith("- "));
		assert.deepEqual(lines, [
			`- Tests never touch the network. (fact, you said it; #${said})`,
			`- Dreams run in a detached worker. (decision; #${decision})`,
			`- The cache lives in ~/.cache/demo. (fact; #${fact})`,
			`- Answers are short. (preference, you said it; #${asked})`,
		]);
		assert.match(brief, /^Memory from earlier sessions/);
		assert.match(brief, /\nFor demo:\n/);
		assert.match(brief, /\nAbout you:\n/);
		assert.ok(!brief.includes(`#${elsewhere})`));
		assert.deepEqual(ids, [asked, said, decision, fact], "strongest first: what the user said, by kind");
	});

	it("keeps at most 12 claims, and gives nothing for a project without claims", () => {
		const store = memory();
		for (let index = 0; index < 20; index++) save(store, `Rule number ${index}.`, { at: index });
		const lines = memoryBrief(store, PROJECT, NOW)!
			.text.split("\n")
			.filter((line) => line.startsWith("- "));
		assert.equal(lines.length, 12);
		assert.equal(lines[0], `- Rule number 19. (fact; #20)`);
		assert.equal(memoryBrief(store, { id: "github.com/me/empty", name: "empty" }, NOW), undefined);
		store.close();
	});

	it("ranks what sessions read more above what they read less, and leaves out unused observed claims", () => {
		const store = memory();
		const now = 200 * DAY;
		const quiet = save(store, "The cache lives in ~/.cache/demo.", { at: 150 * DAY });
		const read = save(store, "Run the tests with npm test.", { at: 140 * DAY });
		const unused = save(store, "Logs go to /var/log/demo.", { at: 10 * DAY });
		const oldButRead = save(store, "Builds use esbuild.", { at: 10 * DAY });
		const oldButSaid = save(store, "Never push on Fridays.", { at: 10 * DAY, saidByUser: true });
		const log = store.db.prepare("INSERT INTO reads (claim, at) VALUES (?, ?)");
		for (const at of [190, 191, 192]) log.run(read, at * DAY);
		log.run(oldButRead, 180 * DAY);
		log.run(unused, 20 * DAY);
		const { ids } = memoryBrief(store, PROJECT, now)!;
		store.close();
		assert.deepEqual(ids, [oldButSaid, read, oldButRead, quiet]);
		assert.ok(!ids.includes(unused), "observed, older than 90 days, read only long ago");
	});

	it("starts a session's context with the brief, and creates no store when there is none", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-brief-")));
		const repo = join(root, "repo");
		mkdirSync(repo);
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const app = openApp(join(root, "home"), true);
		const first = await openSession(app, createSession(app.paths.sessions, repo), {}, context);
		await (await first.submit(first.root, "hello", context))?.wait(context);
		const brief = async (session: typeof first) =>
			(await session.root.entries({}, 50, undefined, context)).items
				.flatMap((entry) => entry.model ?? [])
				.flatMap((message) => (message.role === "system" ? [message.sections?.memory_brief ?? ""] : []))
				.join("\n");
		assert.equal(await brief(first), "");
		assert.equal(existsSync(memoryPath(app.paths.home)), false, "no store is made for a brief");
		await first.close();

		const store = openMemory(memoryPath(app.paths.home));
		const project = await projectOf(repo);
		store.db.prepare("INSERT OR IGNORE INTO projects (id, name) VALUES (?, ?)").run(project.id, project.name);
		save(store, "Run the tests with npm test.", { project: project.id, saidByUser: true });
		store.close();
		const second = await openSession(app, createSession(app.paths.sessions, repo), {}, context);
		await (await second.submit(second.root, "hello", context))?.wait(context);
		assert.match(
			await brief(second),
			/<memory_brief>\nMemory from earlier sessions[\s\S]*- Run the tests with npm test\. \(fact, you said it; #1\)/,
		);
		await second.close();
		rmSync(root, { recursive: true, force: true });
	});
});
