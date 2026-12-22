import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Conversation } from "@earendil-works/pi-durable";
import { AgentsDoc } from "../src/agents/docs.ts";
import { JOB_RESULT_ENTRY, JobsDoc } from "../src/repl/jobs.ts";
import type { OpenOptions } from "../src/session.ts";
import { messageText } from "../src/transcript-rows.ts";
import {
	approval,
	ask,
	cell,
	context,
	lastResult,
	notices,
	open,
	parkedForMessages,
	records,
	settled,
	setupCommand,
	until,
	workspace,
} from "./fixtures/agents.ts";

describe("subagents", () => {
	it("stop the background jobs of a child that is stopped or removed, without telling or waking it", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			// Each child leaves a job that would touch a file outside its folder 5 s on: one then keeps busy, one finishes.
			const marks = dirname(where.repo);
			const job = (mark: string) => `j = await bash("sleep 5; touch ${join(marks, mark)}", yield_after=0.1)`;
			const task = (code: string) => JSON.stringify(`\`\`\`python\n${code}\n\`\`\``);
			const busy = `${job("stopped")}\nawait bash("sleep 600", yield_after=None)`;
			await cell(
				session.root,
				`await spawn("busy", ${task(busy)}, mode="review")\nawait spawn("quick", ${task(job("removed"))}, mode="review")`,
			);
			await until("quick to finish", async () =>
				(await records(session, session.root.id)).quick?.state.kind === "done" ? true : undefined,
			);
			const children = await records(session, session.root.id);
			const owners = new Set([children.busy!.conversationId, children.quick!.conversationId]);
			await until("both jobs to run", async () => {
				const jobs = Object.values((await session.harness.snapshot(JobsDoc, context))?.jobs ?? {});
				return jobs.filter((each) => owners.has(each.conversationId)).length === 2 ? true : undefined;
			});

			await cell(session.root, 'await stop("busy")\nawait remove("quick")');
			await sleep(6_000);
			assert.equal(existsSync(join(marks, "stopped")), false, "the stopped child's job was stopped");
			assert.equal(existsSync(join(marks, "removed")), false, "the removed child's job was stopped");
			const jobs = Object.values((await session.harness.snapshot(JobsDoc, context))?.jobs ?? {});
			assert.deepEqual(
				jobs.filter((each) => owners.has(each.conversationId)).map((each) => each.state.kind),
				["cancelled", "cancelled"],
			);
			const after = await records(session, session.root.id);
			assert.deepEqual([after.busy?.state.kind, after.quick?.state.kind], ["stopped", "removed"]);
			const busyEntries = await (await session.harness.conversation(after.busy!.conversationId, context))!.entries(
				{},
				200,
				undefined,
				context,
			);
			assert.equal(busyEntries.items.filter((entry) => entry.kind === JOB_RESULT_ENTRY).length, 0);
		} finally {
			await session.close();
		}
	});

	it("wake a child that finished with a job running when the job ends, with its result", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const code = 'j = await bash("sleep 3; echo late", yield_after=0.1)';
			await cell(
				session.root,
				`await spawn("finisher", ${JSON.stringify(`\`\`\`python\n${code}\n\`\`\``)}, mode="review")`,
			);
			const first = await until("the first run", async () => {
				const record = (await records(session, session.root.id)).finisher;
				return record?.state.kind === "done" ? record : undefined;
			});
			const roundOf = async () =>
				(await session.harness.snapshot(AgentsDoc, session.root.id, context))!.runtime.finisher!.round;
			const firstRound = await roundOf();
			const child = (await session.harness.conversation(first.conversationId, context))!;
			const told = await until("the job's result in the child", async () => {
				const page = await child.entries({}, 200, undefined, context);
				return page.items.find((entry) => entry.kind === JOB_RESULT_ENTRY);
			});
			assert.match(
				messageText(told.model![0]!),
				/<job_result id="job-\w+" status="done" exit="0">\n\$ sleep 3; echo late\nlate/,
			);
			// The result woke it for a second run, which settled as done again.
			await until("the second run", async () => {
				const record = (await records(session, session.root.id)).finisher;
				return record?.state.kind === "done" && (await roundOf()) > firstRound ? true : undefined;
			});
		} finally {
			await session.close();
		}
	});

	it("wait_agents with no names returns at once with nothing running, and parks while a job or a child is", async () => {
		const where = workspace();
		const session = await open(where);
		// The newest entry, the marker a wait result of the next turn is newer than.
		const newest = async (conversation: Conversation) =>
			(await conversation.entries({ order: "descending" }, 1, undefined, context)).items[0]?.id ?? 0;
		// The output of the `wait_agents` result of the turn started after `after`.
		const waitResult = (conversation: Conversation, after: number) =>
			until(
				"the empty wait to return",
				async () => {
					const page = await conversation.entries({ order: "descending" }, 20, undefined, context);
					for (const entry of page.items) {
						if (entry.id <= after) break;
						const message = entry.model?.[0];
						if (message?.role === "toolResult" && message.toolName === "wait_agents") {
							return messageText(message);
						}
					}
					return undefined;
				},
				15_000,
			);
		// A turn whose empty wait must park, because something can still report back and end it.
		const parks = async (content: string) => {
			const before = await newest(session.root);
			const turn = await session.root.submit({ type: "input", content }, context);
			assert.equal(
				(await waitResult(session.root, before)).startsWith("Nothing is running"),
				false,
				`${content}: the wait returned at once instead of parking`,
			);
			assert.equal((await turn.wait(context)).status, "done", `${content}: what reported back did not end the wait`);
		};
		try {
			// Nothing is running: only the user's next message could end the wait, so the call says so and the turn ends.
			const idle = await session.root.submit({ type: "input", content: "wait-nothing" }, context);
			assert.match(await waitResult(session.root, 0), /^Nothing is running: /m);
			assert.equal((await idle.wait(context)).status, "done", "the turn settles instead of holding a parked call");

			// A background job of the conversation is running, then a child that can message this conversation.
			await parks("wait-job");
			await parks("wait-child");
			await settled(session, session.root, ["talker"]);
			await session.root.waitForIdle(context);

			// A child's empty wait keeps parking: its parent, a sibling or the user can still message it.
			await cell(session.root, 'await spawn("waiter", "wait-message", mode="review")');
			const waiter = (await records(session, session.root.id)).waiter!;
			await parkedForMessages(session, waiter.conversationId);
			const waiterConversation = (await session.harness.conversation(waiter.conversationId, context))!;
			const parked = await waiterConversation.entries({ order: "descending" }, 20, undefined, context);
			assert.equal(
				parked.items.some((entry) => {
					const message = entry.model?.[0];
					return (
						message?.role === "toolResult" &&
						message.toolName === "wait_agents" &&
						messageText(message).startsWith("Nothing is running")
					);
				}),
				false,
				"the child's wait returned at once instead of parking",
			);
			await session.submit(waiterConversation, "go on then", context);
			assert.equal(
				(await settled(session, session.root, ["waiter"])).waiter?.state.kind,
				"done",
				"the message ended the child's wait and it went on",
			);
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});

	it("wait_agents returns on the first finished child with policy any, and on a message", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await ask(session.root, "first-of");
			const first = await lastResult(session.root, "wait_agents");
			assert.match(
				first,
				/^quick: done\ncheck: unverified, it ended without calling finish\(\.\.\.\)\nThe `python` call finished\. Its output:\n\n```\nREADME: # demo\n```/m,
			);
			assert.match(first, /^slow: running$/m);
			await settled(session, session.root, ["slow"]);
			await session.root.waitForIdle(context);

			const other = workspace();
			const second = await open(other);
			try {
				await ask(second.root, "hear-from");
				const heard = await lastResult(second.root, "wait_agents");
				assert.equal(
					heard,
					'<agent_message from="talker" relationship="child">\nhello from below\n</agent_message>',
				);
				assert.equal(
					(await records(second, second.root.id)).slow?.state.kind,
					"running",
					"woken before slow finished",
				);
				await settled(second, second.root, ["slow", "talker"]);
				await second.root.waitForIdle(context);
			} finally {
				await second.close();
			}
		} finally {
			await session.close();
		}
	});

	it("wait_agents returns on a steer from the user, of the root or of a running child, which is read next", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await session.root.submit({ type: "input", content: "deep-team" }, context);
			await parkedForMessages(session, session.root.id);
			await session.submit(session.root, "news for main", context, "steer");
			const heard = await until("the root's wait to return", async () =>
				(await session.root.entries({}, 100, undefined, context)).items.some(
					(entry) => entry.model?.[0]?.role === "toolResult" && entry.model[0].toolName === "wait_agents",
				)
					? lastResult(session.root, "wait_agents")
					: undefined,
			);
			assert.equal(heard, "A message for you is queued; you will read it right after this call.");
			assert.equal((await records(session, session.root.id)).keeper?.state.kind, "running", "woken before keeper");
			await settled(session, session.root, ["keeper"]);
			await session.root.waitForIdle(context);

			await cell(session.root, 'await spawn("holder", "nest-hold", mode="review")');
			const holder = (await records(session, session.root.id)).holder!;
			await parkedForMessages(session, holder.conversationId);
			const child = (await session.harness.conversation(holder.conversationId, context))!;
			await session.submit(child, "news for holder", context);
			const order = await until("the holder's wait to return and the steer to follow it", async () => {
				const page = await child.entries({ order: "ascending" }, 200, undefined, context);
				const texts = page.items.flatMap((entry) => {
					const message = entry.model?.[0];
					if (message?.role === "toolResult" && message.toolName === "wait_agents") return [messageText(message)];
					return message?.role === "user" && messageText(message) === "news for holder" ? ["steer"] : [];
				});
				return texts.length === 2 ? texts : undefined;
			});
			assert.deepEqual(order, ["A message for you is queued; you will read it right after this call.", "steer"]);
		} finally {
			await session.close();
		}
	});

	it("run the project's worktree setup once the user approved it, without provider keys, and stop the child when it fails", async () => {
		const where = workspace();
		const command = "echo prepared > SETUP.txt && (printenv MAKORA_TEST_API_KEY || echo no key) && echo setup ok";
		setupCommand(where, command);
		process.env.MAKORA_TEST_API_KEY = "secret";
		let session = await open(where);
		try {
			await cell(session.root, 'await spawn("unapproved", "review", mode="review")');
			const unapproved = (await settled(session, session.root, ["unapproved"])).unapproved!;
			assert.equal(unapproved.state.kind, "done", "a child whose setup is not approved still runs");
			assert.ok(unapproved.worktree.kind === "worktree");
			assert.equal(existsSync(join(unapproved.worktree.root, "SETUP.txt")), false, "the command did not run");
			const { sha256 } = approval(where, command);
			const [told] = await notices(session, unapproved.conversationId);
			assert.ok(told?.includes("not approved") && told.includes(command) && told.includes(sha256), told);
			await session.root.waitForIdle(context);
			const [parentTold] = await notices(session, session.root.id);
			assert.ok(parentTold?.startsWith("unapproved: ") && parentTold.includes(sha256), parentTold);
			await session.close();

			const asked: string[] = [];
			const askSetup: OpenOptions["askSetup"] = async (request) => {
				asked.push(request.command);
				return true;
			};
			session = await open(where, { askSetup });
			const readSetup = (label: string) =>
				`\`\`\`python\nprint("${label}", open("SETUP.txt").read().strip())\n\`\`\``;
			await cell(session.root, `await spawn("prepared", ${JSON.stringify(readSetup("first:"))}, mode="review")`);
			const prepared = (await settled(session, session.root, ["prepared"])).prepared!;
			assert.ok(prepared.state.kind === "done");
			assert.match(prepared.state.result.summary, /first: prepared/, "the command ran in the child's worktree");
			assert.deepEqual(asked, [command]);
			assert.ok(prepared.worktree.kind === "worktree");
			assert.equal(existsSync(prepared.worktree.root), false, "the checkout went when the run settled");
			const firstAt = prepared.state.at;
			assert.deepEqual(await notices(session, prepared.conversationId), [`$ ${command}\nno key\nsetup ok`]);
			const settings = JSON.parse(readFileSync(join(where.home, "settings.json"), "utf8"));
			assert.deepEqual(settings.agents.approvedSetups, [approval(where, command)], "the approval is kept");
			await cell(session.root, `await spawn("again", ${JSON.stringify(readSetup("again:"))}, mode="review")`);
			const again = (await settled(session, session.root, ["again"])).again!;
			assert.ok(again.state.kind === "done" && /again: prepared/.test(again.state.result.summary));
			assert.deepEqual(asked, [command], "an approved command is not asked about again");

			// A follow-up adds the checkout again before the child's next cell, and runs the approved command in it.
			const child = (await session.harness.conversation(prepared.conversationId, context))!;
			await session.submit(child, readSetup("follow-up:"), context);
			const second = await until("the follow-up's result", async () => {
				const state = (await records(session, session.root.id)).prepared?.state;
				return state?.kind === "done" && state.at > firstAt ? state : undefined;
			});
			assert.match(second.result.summary, /follow-up: prepared/);
			assert.equal(existsSync(prepared.worktree.root), false, "deleted again once the follow-up settled");
			assert.deepEqual(asked, [command], "re-adding the checkout asks nothing");

			setupCommand(where, "echo broken >&2; exit 3");
			await cell(session.root, 'await spawn("broken", "review", mode="review")');
			const broken = (await settled(session, session.root, ["broken"])).broken!;
			assert.deepEqual(broken.state.kind === "stopped" && [broken.state.reason, broken.state.detail], [
				"error",
				"worktree setup failed",
			]);
		} finally {
			delete process.env.MAKORA_TEST_API_KEY;
			await session.close();
		}
	});
});
