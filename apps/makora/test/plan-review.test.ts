import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { PlanModeDoc, planDir } from "../src/repl/plan-mode.ts";
import {
	NO_REVIEWER,
	type PlanAnswer,
	PlanReviewDoc,
	planSlices,
	planTitle,
	recordAnswer,
	SLICE_DONE_DEFAULT,
} from "../src/repl/plan-review.ts";
import { type MakoraSession, type OpenOptions, openSession } from "../src/session.ts";
import { createSession, readSession } from "../src/sessions.ts";
import { TodosDoc } from "../src/todos.ts";
import { messageText } from "../src/transcript-rows.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;

/** A session over a temp makora home and an empty folder, on the fake model that runs fenced python blocks. */
function open(options: OpenOptions): Promise<MakoraSession> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-plan-review-")));
	const [home, cwd] = [join(root, "home"), join(root, "work")];
	writeSettings(home);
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

describe("a plan's slices as todo items", () => {
	it("makes one item per numbered slice, its Done when the item's done_when, a default without one", () => {
		const markdown = [
			"# Plan",
			"## Slices",
			"1. **Document** and tool. Done when: test/plan-review.test.ts passes.",
			"2. Review screen drawing the plan,",
			"   opened on pending.",
			"   - **Done when:** the screen shows in tmux.",
			"3. Top bar tag.",
			"## Checks",
			"1. not a slice",
		].join("\n");
		assert.deepEqual(planSlices(markdown), [
			{ text: "Document and tool.", doneWhen: "test/plan-review.test.ts passes." },
			{ text: "Review screen drawing the plan, opened on pending.", doneWhen: "the screen shows in tmux." },
			{ text: "Top bar tag.", doneWhen: SLICE_DONE_DEFAULT },
		]);
		assert.deepEqual(planSlices("# Plan\n1. no slices section"), []);
	});

	it("takes the plan's title from its first `# ` heading", () => {
		assert.equal(planTitle("# Plan\n\n## Why\nbody"), "Plan");
		assert.equal(planTitle("  ## Slices\n1. x\n"), undefined);
		assert.equal(planTitle("no heading at all"), undefined);
	});
});

/** A session on a pending review of a two-slice plan; `reopen` closes it and opens it again, as a restart does. */
async function pendingReview(): Promise<{
	session: MakoraSession;
	answer: (kind: "approve" | "revise") => Promise<PlanAnswer>;
	reopen: () => Promise<MakoraSession>;
}> {
	let session = await open({ reviewsPlans: true });
	const plan = "# Plan\n## Slices\n1. One. Done when: one passes.\n2. Two.\n";
	const path = writePlan(session, plan);
	await session.harness.commit(async (tx) => {
		(await tx.doc(PlanModeDoc, session.root.id)).on = true;
		(await tx.doc(PlanReviewDoc, session.root.id)).review = { kind: "pending", path, at: 7 };
	}, context);
	const home = join(session.meta.cwd, "..", "home");
	return {
		session,
		answer: async (kind) =>
			kind === "approve"
				? { kind, path, at: 7, slices: planSlices(plan), title: planTitle(plan) }
				: { kind, path, at: 7, feedback: "split slice 2" },
		reopen: async () => {
			const meta = readSession(openApp(home, true).paths.sessions, session.meta.id)!;
			await session.close();
			session = await openSession(openApp(home, true), meta, { reviewsPlans: true }, context);
			return session;
		},
	};
}

async function userTexts(session: MakoraSession): Promise<string[]> {
	const page = await session.root.entries({}, 50, undefined, context);
	return page.items.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "user" ? [messageText(message)] : [];
	});
}

describe("answering a plan review", () => {
	it("approving turns plan mode off, seeds the todos and sends the message, all still there after a restart", async () => {
		const review = await pendingReview();
		const answer = await review.answer("approve");
		const submission = await review.session.answerPlan(review.session.root, answer, context);
		await submission?.wait(context);
		const session = await review.reopen();
		try {
			assert.equal((await session.harness.snapshot(PlanModeDoc, session.root.id, context))?.on, false);
			assert.equal(
				(await session.harness.snapshot(PlanReviewDoc, session.root.id, context))?.review.kind,
				"approved",
			);
			assert.deepEqual(
				(await session.harness.snapshot(TodosDoc, session.root.id, context))?.items.map((item) => [
					item.text,
					item.doneWhen,
				]),
				[
					["One.", "one passes."],
					["Two.", SLICE_DONE_DEFAULT],
				],
			);
			assert.equal((await session.harness.snapshot(TodosDoc, session.root.id, context))?.intent, "Plan");
			assert.ok((await userTexts(session)).includes(`Plan approved: implement ${answer.path}.`));
		} finally {
			await session.close();
		}
	});

	it("leaves the todo list's intent alone when the approving answer carries no title", async () => {
		const review = await pendingReview();
		const withTitle = await review.answer("approve");
		assert.ok(withTitle.kind === "approve");
		const answer: PlanAnswer = { kind: "approve", path: withTitle.path, at: withTitle.at, slices: withTitle.slices };
		await (await review.session.answerPlan(review.session.root, answer, context))?.wait(context);
		try {
			assert.equal((await review.session.harness.snapshot(TodosDoc, review.session.root.id, context))?.intent, "");
		} finally {
			await review.session.close();
		}
	});

	it("keep planning records the feedback, sends it and leaves plan mode on", async () => {
		const review = await pendingReview();
		const answer = await review.answer("revise");
		await (await review.session.answerPlan(review.session.root, answer, context))?.wait(context);
		const { session } = review;
		try {
			assert.equal((await session.harness.snapshot(PlanModeDoc, session.root.id, context))?.on, true);
			assert.deepEqual((await session.harness.snapshot(PlanReviewDoc, session.root.id, context))?.review, {
				kind: "revise",
				path: answer.path,
				at: 7,
				feedback: "split slice 2",
			});
			assert.ok((await userTexts(session)).includes(`Keep planning ${answer.path}: split slice 2`));
		} finally {
			await session.close();
		}
	});

	it("a commit that fails after recording the answer leaves neither the answer nor plan mode off", async () => {
		const review = await pendingReview();
		const answer = await review.answer("approve");
		await assert.rejects(
			review.session.harness.commit(async (tx) => {
				await recordAnswer(tx, review.session.root.id, answer);
				throw new Error("crash before the message is admitted");
			}, context),
			/crash before/,
		);
		const session = await review.reopen();
		try {
			assert.equal((await session.harness.snapshot(PlanModeDoc, session.root.id, context))?.on, true);
			assert.equal(
				(await session.harness.snapshot(PlanReviewDoc, session.root.id, context))?.review.kind,
				"pending",
			);
			assert.deepEqual(await userTexts(session), []);
		} finally {
			await session.close();
		}
	});

	it("refuses a second answer to the same review", async () => {
		const review = await pendingReview();
		const answer = await review.answer("approve");
		await (await review.session.answerPlan(review.session.root, answer, context))?.wait(context);
		try {
			await assert.rejects(review.session.answerPlan(review.session.root, answer, context), /already answered/);
		} finally {
			await review.session.close();
		}
	});
});
