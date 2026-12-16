import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { planDir } from "../src/repl/plan-mode.ts";
import { NO_REVIEWER, PlanReviewDoc } from "../src/repl/plan-review.ts";
import { type MakoraSession, type OpenOptions, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { messageText } from "../src/transcript-rows.ts";

const context = BACKGROUND_CONTEXT;

/** A session over a temp makora home and an empty folder, on the fake model that runs fenced python blocks. */
function open(options: OpenOptions): Promise<MakoraSession> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-plan-review-")));
	const [home, cwd] = [join(root, "home"), join(root, "work")];
	mkdirSync(home);
	mkdirSync(cwd);
	const app = openApp(home, true);
	return openSession(app, createSession(app.paths.sessions, cwd), options, context);
}

/** Write a plan file into the session's plans folder and return its path. */
function writePlan(session: MakoraSession, markdown: string): string {
	const dir = planDir(join(session.meta.cwd, "..", "home"), session.meta.id);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "plan.md");
	writeFileSync(path, markdown);
	return path;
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

async function review(session: MakoraSession) {
	return (await session.harness.snapshot(PlanReviewDoc, session.root.id, context))?.review ?? { kind: "none" };
}

describe("plan_ready in a cell", () => {
	it("records the review as pending for a plan file under the plans folder", async () => {
		const session = await open({ reviewsPlans: true });
		try {
			const path = writePlan(session, "# Plan\n");
			const output = await cell(session.root, `print(await plan_ready(${JSON.stringify(path)}))`);
			assert.match(output, /is with the user for review/);
			const pending = await review(session);
			assert.equal(pending.kind, "pending");
			assert.equal(pending.kind === "pending" ? pending.path : undefined, path);
		} finally {
			await session.close();
		}
	});

	it("refuses a path outside the plans folder, and a plan file that does not exist, recording nothing", async () => {
		const session = await open({ reviewsPlans: true });
		try {
			const outside = join(session.meta.cwd, "plan.md");
			writeFileSync(outside, "# Plan\n");
			const missing = join(planDir(join(session.meta.cwd, "..", "home"), session.meta.id), "gone.md");
			const output = await cell(
				session.root,
				[
					`for path in (${JSON.stringify(outside)}, ${JSON.stringify(missing)}):`,
					"    try:",
					"        await plan_ready(path)",
					"    except HostError as error:",
					'        print("refused:", error)',
				].join("\n"),
			);
			assert.match(output, /refused: plan_ready: the plan must be under .*plans/);
			assert.match(output, /refused: plan_ready: no plan file at .*gone\.md/);
			assert.deepEqual(await review(session), { kind: "none" });
		} finally {
			await session.close();
		}
	});

	it("records nothing where no user can review it, and says so", async () => {
		const session = await open({});
		try {
			const path = writePlan(session, "# Plan\n");
			assert.match(
				await cell(session.root, `print(await plan_ready(${JSON.stringify(path)}))`),
				new RegExp(NO_REVIEWER),
			);
			assert.deepEqual(await review(session), { kind: "none" });
		} finally {
			await session.close();
		}
	});
});
