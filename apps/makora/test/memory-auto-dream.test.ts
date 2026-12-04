import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { closingDream } from "../src/memory/commands.ts";
import { startDream } from "../src/memory/dream.ts";
import { projectOf } from "../src/memory/project.ts";
import { saveClaim } from "../src/memory/save.ts";
import { memoryPath, openMemory } from "../src/memory/store.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";

const DAY = 86_400_000;

/** A repository with one closed session, and an open memory store of its home. */
async function place() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-auto-dream-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	const app = openApp(join(root, "home"), true);
	const session = await openSession(app, createSession(app.paths.sessions, repo), {}, BACKGROUND_CONTEXT);
	await (await session.submit(session.root, "We keep the cache in ~/.cache/demo.", BACKGROUND_CONTEXT))?.wait(
		BACKGROUND_CONTEXT,
	);
	await session.close();
	const project = await projectOf(repo);
	const store = openMemory(memoryPath(app.paths.home));
	return { root, repo, app, project, store };
}

describe("the dream a closing session starts", () => {
	it("sweeps changed sessions at most once a day with autoSweep on, and starts nothing with it off", async () => {
		const { root, app, project, store } = await place();
		const now = Date.now();
		const sweepOn = { autoSweep: true, autoDream: false };
		assert.equal(await closingDream(store, app.paths.sessions, project, sweepOn, now), "sweep");
		assert.equal(
			await closingDream(store, app.paths.sessions, project, { autoSweep: false, autoDream: false }, now),
			undefined,
		);
		// A sweep of the project started an hour ago: the next waits for the day to pass.
		const start = startDream(
			store,
			app.paths.home,
			{ project, cwd: root, budgetUsd: 1, kind: "sweep" },
			now - DAY / 24,
		);
		assert.equal(start.kind, "started");
		store.db.prepare("UPDATE dreams SET status = 'completed' WHERE kind = 'sweep'").run();
		assert.equal(await closingDream(store, app.paths.sessions, project, sweepOn, now), undefined);
		assert.equal(await closingDream(store, app.paths.sessions, project, sweepOn, now + DAY), "sweep");
		store.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("consolidates waiting claims with autoDream on when no sweep is due", async () => {
		const { root, app, project, store } = await place();
		const now = Date.now();
		const both = { autoSweep: true, autoDream: true };
		// Every session was read: no sweep is due.
		store.db.prepare("UPDATE sessions SET dreamed_through = ?").run(now + DAY);
		assert.equal(await closingDream(store, app.paths.sessions, project, both, now), undefined);
		saveClaim(
			store,
			{
				statement: "The cache lives in ~/.cache/demo.",
				kind: "fact",
				subject: undefined,
				scope: "project",
				quote: undefined,
				files: [],
				saidByUser: false,
				userAsked: false,
			},
			{ project: project.id, session: undefined, commit: "", now },
		);
		assert.equal(await closingDream(store, app.paths.sessions, project, both, now), "consolidate");
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
});
