import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { PlanModeDoc } from "../src/repl/plan-mode.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import type { ToolCellStatus } from "../src/tool-cell.ts";
import { type FeedRow, holdRunningTools, lastAnswer, SessionFeed } from "../src/tui/session-feed.ts";

describe("session feed", () => {
	it("stops cleanly while a derived refresh is pending and the session then closes", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			const home = mkdtempSync(join(tmpdir(), "makora-home-"));
			const app = openApp(home, true);
			const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
			const feed = new SessionFeed(session, session.root);
			await feed.start();
			const changed = new Promise<void>((resolve) => feed.onChange(resolve));
			await session.submit(session.root, "hello", BACKGROUND_CONTEXT);
			await changed;

			await feed.stop();
			await session.close();
			await sleep(500);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
		assert.deepEqual(rejections, []);
	});
});

describe("the feed's plan mode", () => {
	it("is off until the conversation's plan-mode document says on, and shows it after a refresh", async () => {
		const home = mkdtempSync(join(tmpdir(), "makora-home-"));
		const app = openApp(home, true);
		const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
		const feed = new SessionFeed(session, session.root);
		try {
			await feed.start();
			assert.equal(feed.state.planMode, false);
			await session.harness.commit(async (tx) => {
				(await tx.doc(PlanModeDoc, session.root.id)).on = true;
			}, BACKGROUND_CONTEXT);
			await feed.refresh();
			assert.equal(feed.state.planMode, true);
		} finally {
			await feed.stop();
			await session.close();
		}
	});
});

describe("the row of a running cell", () => {
	it("goes after what arrived while it ran, so a message never reads under its spinner", () => {
		const tool = (status: ToolCellStatus): FeedRow => ({
			kind: "tool",
			key: "tool",
			cell: { callId: "c1", name: "python", args: {}, status },
		});
		const asked: FeedRow = { kind: "user", key: "asked", text: "run the suite", images: [] };
		const told: FeedRow = { kind: "user", key: "told", text: "child says hi", images: [] };
		const keys = (rows: readonly FeedRow[]) => rows.map((row) => row.key);

		const running = tool({ kind: "running", startedAt: 0 });
		assert.deepEqual(keys(holdRunningTools([asked, running, told])), ["asked", "told", "tool"]);
		// Only a running row moves: a call that finished stays where it happened.
		const done = tool({ kind: "done", isError: false, durationMs: 1_200 });
		assert.deepEqual(keys(holdRunningTools([asked, done, told])), ["asked", "tool", "told"]);
		assert.deepEqual(keys(holdRunningTools([asked, told])), ["asked", "told"]);
	});
});

describe("the aside's note", () => {
	it("is the newest answer that has text, and nothing before one arrives", () => {
		assert.equal(
			lastAnswer([
				{ kind: "assistant", key: "answer", text: "Use the second approach.", streaming: false },
				{ kind: "user", key: "ask", text: "Which approach?", images: [] },
				{ kind: "assistant", key: "thinking", text: "  \n ", streaming: false },
			]),
			"Use the second approach.",
		);
		assert.equal(lastAnswer([{ kind: "user", key: "ask", text: "Which approach?", images: [] }]), undefined);
		assert.equal(lastAnswer([]), undefined);
	});
});
