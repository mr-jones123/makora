import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import { openApp } from "../src/app.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";

describe("the aside thread", () => {
	it("forks the conversation's context and offers the model only read", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			await session.submit(session.root, "what does notes.txt say?", BACKGROUND_CONTEXT);
			const aside = await session.openAside(BACKGROUND_CONTEXT);

			assert.notEqual(aside.id, session.root.id);
			const tools = (await aside.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name);
			assert.deepEqual(tools, ["read"]);
			// The fork shares the history through the entry it was taken at, so the aside sees what was said.
			const context = await aside.context(BACKGROUND_CONTEXT);
			assert.ok(
				context.messages.some(
					(message) => message.role === "user" && contentText(message.content).includes("notes.txt"),
				),
			);
			await session.close();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("starts a new conversation when the session has said nothing yet", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		try {
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			const aside = await session.openAside(BACKGROUND_CONTEXT);
			assert.notEqual(aside.id, session.root.id);
			const tools = (await aside.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name);
			assert.deepEqual(tools, ["read"]);
			await session.close();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
