import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { openSession } from "../src/session.ts";
import { createSession, readSession, sessionDir } from "../src/sessions.ts";
import { lockInChild } from "./fixtures/lock-child.ts";

describe("open session", () => {
	it("leaves the session unlocked when opening fails after the harness is up", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const auth = join(home, "auth.json");
		writeFileSync(auth, "{not json");
		const app = openApp(home, false);
		const meta = createSession(app.paths.sessions, home);

		await assert.rejects(openSession(app, meta, {}, BACKGROUND_CONTEXT), /Corrupt auth file/);
		const other = lockInChild(app.paths.sessions, meta.id, 0);
		assert.deepEqual(await other.outcome, { locked: true });
		await once(other.child, "exit");

		rmSync(auth);
		const session = await openSession(app, meta, {}, BACKGROUND_CONTEXT);
		await session.close();
	});

	it("removes a session nothing was typed in, and keeps the one that was", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const untouched = createSession(app.paths.sessions, home);
			await (await openSession(app, untouched, {}, BACKGROUND_CONTEXT)).close();
			assert.equal(existsSync(sessionDir(app.paths.sessions, untouched.id)), false);

			const typed = createSession(app.paths.sessions, home);
			const session = await openSession(app, typed, {}, BACKGROUND_CONTEXT);
			await session.submit(session.root, "name this session", BACKGROUND_CONTEXT);
			assert.ok(readSession(app.paths.sessions, typed.id)?.lastInputAt !== undefined);
			await session.close();
			assert.equal(existsSync(sessionDir(app.paths.sessions, typed.id)), true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("stamps input on a meta written before sessions recorded it, so an old session is not an empty one", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const meta = createSession(app.paths.sessions, home);
			const first = await openSession(app, meta, {}, BACKGROUND_CONTEXT);
			await first.submit(first.root, "written before lastInputAt existed", BACKGROUND_CONTEXT);
			await first.close();

			// What that older makora left behind: an entry, and a meta that does not say it has input.
			const file = join(sessionDir(app.paths.sessions, meta.id), "meta.json");
			const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			delete stored.lastInputAt;
			writeFileSync(file, JSON.stringify(stored));

			await (await openSession(app, meta, {}, BACKGROUND_CONTEXT)).close();
			assert.ok(readSession(app.paths.sessions, meta.id)?.lastInputAt !== undefined);
			assert.equal(existsSync(sessionDir(app.paths.sessions, meta.id)), true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("sends a queued prompt now by withdrawing it and submitting it as a steer", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			// A cell that sleeps keeps the run busy while the next input queues behind it.
			await session.submit(session.root, "```python\nimport time\ntime.sleep(3)\n```", BACKGROUND_CONTEXT);
			const queued = await session.submit(session.root, "note for the run", BACKGROUND_CONTEXT);
			assert.ok(queued !== undefined);
			assert.equal((await queued.status(BACKGROUND_CONTEXT)).status, "queued");

			assert.equal(
				await session.sendQueued(session.root, queued.id, "note for the run", BACKGROUND_CONTEXT),
				"sent",
			);
			assert.equal((await queued.status(BACKGROUND_CONTEXT)).status, "unanswered");
			await session.close();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("places every waiting steer at one tool boundary, so none waits behind another", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			const turn = await session.submit(
				session.root,
				"```python\nimport time\ntime.sleep(3)\n```",
				BACKGROUND_CONTEXT,
			);
			await session.submit(session.root, "first steer", BACKGROUND_CONTEXT, "steer");
			await session.submit(session.root, "second steer", BACKGROUND_CONTEXT, "steer");
			await turn?.wait(BACKGROUND_CONTEXT);
			await session.root.waitForIdle(BACKGROUND_CONTEXT);
			const page = await session.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
			const kinds = page.items.flatMap((entry) => (entry.model?.[0] === undefined ? [] : [entry.model[0].role]));
			const result = kinds.indexOf("toolResult");
			assert.deepEqual(kinds.slice(result, result + 3), ["toolResult", "user", "user"], kinds.join(" "));
			await session.close();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("leaves a prompt that already settled where it is", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			const settled = await session.submit(session.root, "hello", BACKGROUND_CONTEXT);
			assert.ok(settled !== undefined);
			await settled.wait(BACKGROUND_CONTEXT);
			assert.equal(await session.sendQueued(session.root, settled.id, "hello", BACKGROUND_CONTEXT), "gone");
			await session.close();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
