import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MessageLogDoc } from "../src/agents/docs.ts";
import { AGENT_RESULT_ENTRY, type AgentResultData } from "../src/agents/prompts.ts";
import { messageText } from "../src/transcript-rows.ts";
import {
	ask,
	cell,
	context,
	doneAfter,
	finishedReviewer,
	git,
	open,
	records,
	resultReports,
	settled,
	until,
	userTree,
	workspace,
} from "./fixtures/agents.ts";

describe("subagents", () => {
	it("run review and write children in parallel, each in its own worktree, and hand back results", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const before = userTree(where.repo);
			await ask(session.root, "trio");
			let mostRunning = 0;
			const done = await until("three finished children", async () => {
				const children = await records(session, session.root.id);
				const states = Object.values(children).map((each) => each.state.kind);
				mostRunning = Math.max(mostRunning, states.filter((state) => state === "running").length);
				return states.length === 3 && states.every((state) => state === "done") ? children : undefined;
			});
			assert.ok(mostRunning >= 2, `children ran in parallel (at most ${mostRunning} at once)`);

			const base = before.head;
			for (const name of ["reviewer-a", "reviewer-b"]) {
				const record = done[name]!;
				const worktree = record.worktree;
				assert.equal(record.mode, "review");
				assert.ok(worktree.kind === "worktree");
				assert.ok(worktree.root.startsWith(`${where.review}/repo-`), worktree.root);
				assert.equal(worktree.baseCommit, base);
				assert.equal(existsSync(worktree.root), false, "a settled review checkout is deleted");
				assert.ok(record.state.kind === "done");
				assert.equal(record.state.result.mode, "review");
				assert.match(record.state.result.summary, /README: # demo/);
			}

			const writer = done.writer!;
			assert.ok(writer.worktree.kind === "worktree" && writer.worktree.branch !== undefined);
			assert.ok(writer.worktree.root.startsWith(`${where.write}/repo-`), writer.worktree.root);
			assert.equal(existsSync(writer.worktree.root), false, "a settled write worktree's folder is deleted");
			assert.ok(writer.state.kind === "done" && writer.state.result.mode === "write");
			const { result } = writer.state;
			assert.equal(git(where.repo, ["rev-parse", writer.worktree.branch]), result.headCommit);
			assert.equal(git(where.repo, ["show", `${result.headCommit}:CHANGES.md`]), "writer was here");
			assert.deepEqual(result.diffStat, { files: 1, added: 1, removed: 0 });
			assert.equal(git(where.repo, ["log", "-1", "--format=%an", result.headCommit]), "makora");
			assert.equal(git(where.repo, ["worktree", "list"]).split("\n").length, 1, "only the main worktree is left");

			// The parent was not waiting, so each result came back as a follow-up input.
			await session.root.waitForIdle(context);
			const page = await session.root.entries({}, 200, undefined, context);
			const reported = page.items.flatMap((entry) => {
				if (entry.kind !== AGENT_RESULT_ENTRY) return [];
				// Written by the anchor's report.
				const data = entry.data as AgentResultData;
				return [data.name];
			});
			assert.deepEqual(reported.sort(), ["reviewer-a", "reviewer-b", "writer"]);

			assert.deepEqual(userTree(where.repo), before, "the user's index, branch and status are unchanged");
		} finally {
			await session.close();
		}
	});

	it("merge a write child's branch into the main tree, and give back conflicts with the tree left clean", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("writer", "write-change", mode="write")');
			const before = userTree(where.repo);
			const { writer } = await settled(session, session.root, ["writer"]);
			assert.deepEqual(userTree(where.repo), before, "nothing reaches the user's tree before the merge");
			assert.ok(writer?.worktree.kind === "worktree" && writer.state.kind === "done");
			assert.equal(existsSync(writer.worktree.root), false, "the merge needs only the branch, not the folder");
			assert.ok(writer.state.result.mode === "write");
			assert.deepEqual(writer.state.result.diffStat, { files: 1, added: 1, removed: 0 });

			const merged = await cell(session.root, 'print(await merge("writer"))');
			const head = git(where.repo, ["rev-parse", "HEAD"]);
			assert.match(merged, new RegExp(`'merged': True, 'commit': '${head}'`));
			assert.equal(git(where.repo, ["rev-parse", "HEAD^2"]), writer.state.result.headCommit, "the branch landed");
			assert.equal(git(where.repo, ["show", "HEAD:CHANGES.md"]), "writer was here");
			assert.equal(git(where.repo, ["rev-parse", "HEAD^1"]), before.head, "a merge commit on the user's branch");
			assert.equal(git(where.repo, ["status", "--porcelain"]), "");
			const record = (await records(session, session.root.id)).writer!;
			assert.ok(record.state.kind === "merged");
			assert.equal(record.state.mergeCommit, head);

			// A second child writes the same file from the old base; the user's branch now has another version.
			await cell(session.root, `await spawn("rival", "write-change", mode="write", base="${before.head}")`);
			await settled(session, session.root, ["rival"]);
			writeFileSync(join(where.repo, "CHANGES.md"), "the user's own line\n");
			git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qam", "user edit"]);
			const userHead = git(where.repo, ["rev-parse", "HEAD"]);
			const conflict = await cell(session.root, 'print(await merge("rival"))');
			assert.match(conflict, /\{'conflicts': \['CHANGES\.md'\]\}/);
			assert.equal(git(where.repo, ["status", "--porcelain"]), "", "the merge was aborted: the tree is clean");
			assert.equal(git(where.repo, ["rev-parse", "HEAD"]), userHead);
			assert.throws(() => git(where.repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]));
			assert.equal((await records(session, session.root.id)).rival?.state.kind, "done", "a conflict keeps it done");
		} finally {
			await session.close();
		}
	});

	it("delete a settled write child's folder, keep its branch, and add the folder back on its branch for a follow-up", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("writer", "write-change", mode="write")');
			const writer = (await settled(session, session.root, ["writer"])).writer!;
			assert.ok(writer.worktree.kind === "worktree" && writer.worktree.branch !== undefined);
			assert.ok(writer.state.kind === "done" && writer.state.result.mode === "write");
			const { root, branch } = writer.worktree;
			const first = writer.state.result.headCommit;
			const firstAt = writer.state.at;
			assert.equal(existsSync(root), false, "the folder went when the run settled");
			assert.equal(git(where.repo, ["rev-parse", branch]), first, "the branch keeps the work");

			const child = (await session.harness.conversation(writer.conversationId, context))!;
			const followUp =
				'```python\nprint((await bash("git branch --show-current; cat CHANGES.md")).output.strip())\nawait write("MORE.md", "more\\n")\n```';
			await session.submit(child, followUp, context);
			const second = await until("the follow-up's result", async () => {
				const state = (await records(session, session.root.id)).writer?.state;
				return state?.kind === "done" && state.at > firstAt ? state : undefined;
			});
			assert.ok(second.result.mode === "write");
			assert.ok(second.result.summary.includes(`${branch}\nwriter was here`), second.result.summary);
			assert.equal(git(where.repo, ["rev-parse", `${second.result.headCommit}^`]), first, "committed on the branch");
			assert.equal(git(where.repo, ["rev-parse", branch]), second.result.headCommit);
			assert.equal(git(where.repo, ["show", `${branch}:MORE.md`]), "more");
			assert.equal(existsSync(root), false, "deleted again once the follow-up settled");
		} finally {
			await session.close();
		}
	});

	it("tell the parent about a finished child's later round only when an agent woke it or added to it", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const { child, firstAt } = await finishedReviewer(session);

			await session.submit(child, "```python\nprint('asked again')\n```", context);
			const woken = (await records(session, session.root.id)).reviewer?.state.kind;
			assert.ok(woken === "queued" || woken === "running", `the input woke it (${woken})`);
			const second = await doneAfter(session, "reviewer", firstAt);
			assert.match(second.result.summary, /asked again/);
			assert.equal(await resultReports(session, "reviewer"), 1, "the user's own round is not reported");

			await cell(session.root, 'print(await send("reviewer", "one more look please"))');
			const third = await doneAfter(session, "reviewer", second.at);
			assert.equal(await resultReports(session, "reviewer"), 2, "a round the parent woke is reported");

			await session.submit(child, "```python\nimport time\ntime.sleep(6)\n```", context);
			await until("the woken run to start", async () =>
				(await records(session, session.root.id)).reviewer?.state.kind === "running" ? true : undefined,
			);
			await cell(session.root, 'print(await send("reviewer", "the parent has a note"))');
			await doneAfter(session, "reviewer", third.at);
			assert.equal(await resultReports(session, "reviewer"), 3, "a round the parent added to is reported");
		} finally {
			await session.close();
		}
	});

	it("remove a child's worktree, keep an unmerged write branch, and remove a parent's children with it", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await cell(
				session.root,
				'await spawn("reviewer", "review", mode="review")\nawait spawn("writer", "write-change", mode="write")\nawait spawn("keeper", "nest-keep", mode="review")',
			);
			const done = await settled(session, session.root, ["reviewer", "writer", "keeper"]);
			const reviewer = done.reviewer!;
			const writer = done.writer!;
			assert.ok(reviewer.worktree.kind === "worktree" && writer.worktree.kind === "worktree");
			// Deleted when their runs settled: removing them converges on folders that are gone.
			assert.ok(!existsSync(reviewer.worktree.root) && !existsSync(writer.worktree.root));
			const branch = writer.worktree.branch!;

			assert.match(await cell(session.root, 'print(await remove("reviewer"))'), /'removed': \['reviewer'\]/);
			assert.equal(existsSync(reviewer.worktree.root), false, "the review worktree is gone");
			assert.match(await cell(session.root, 'print(await remove("writer"))'), /'removed': \['writer'\]/);
			assert.equal(existsSync(writer.worktree.root), false, "the write worktree is gone");
			assert.equal(
				git(where.repo, ["rev-parse", branch]),
				(writer.state as { result: { headCommit: string } }).result.headCommit,
			);

			// The keeper's grandchild runs a slow cell; removing the keeper stops and removes it first.
			const keeper = done.keeper!;
			const grandchild = await until(
				"the grandchild",
				async () => (await records(session, keeper.conversationId)).grandchild,
			);
			assert.ok(grandchild.worktree.kind === "worktree");
			assert.match(
				await cell(session.root, 'print(await remove("keeper"))'),
				/'removed': \['grandchild', 'keeper'\]/,
			);
			const after = await records(session, keeper.conversationId);
			assert.equal(after.grandchild?.state.kind, "removed");
			assert.equal(existsSync(grandchild.worktree.root), false);
			const states = Object.values(await records(session, session.root.id)).map((each) => each.state.kind);
			assert.deepEqual(states, ["removed", "removed", "removed"]);
			assert.equal(git(where.repo, ["worktree", "list"]).split("\n").length, 1, "only the main worktree is left");
			const graph = await session.harness.watchTaskGraph(context);
			const anchors = Object.values(graph.value.tasks).filter((task) => task.kind === "makora.agent-anchor");
			await graph.stop();
			assert.deepEqual(anchors, [], "every anchor ended");
		} finally {
			await session.close();
		}
	});

	it("deliver a reviewer's message to the writer as a sibling's agent_message, and refuse over-limit sends", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			await ask(session.root, "agents");
			const done = await records(session, session.root.id);
			assert.deepEqual(
				Object.values(done).map((each) => `${each.name}:${each.state.kind}`),
				["reviewer-a:done", "reviewer-b:done", "writer:merged"],
			);
			const writer = await session.harness.conversation(done.writer!.conversationId, context);
			const page = await writer!.entries({ order: "ascending" }, 200, undefined, context);
			const received = page.items.flatMap((entry) => {
				const message = entry.model?.[0];
				return message === undefined ? [] : [messageText(message)];
			});
			const message =
				'<agent_message from="reviewer-b" relationship="sibling">\nreviewer-b says: README.md needs a usage line\n</agent_message>';
			assert.ok(
				received.some((text) => text.includes(message)),
				`the writer read the message:\n${received.join("\n---\n")}`,
			);
			const log = (await session.harness.snapshot(MessageLogDoc, context))!.messages;
			assert.deepEqual(
				log.map((each) => `${each.from} -> ${each.to}: ${each.text}`),
				["reviewer-b -> writer: reviewer-b says: README.md needs a usage line"],
			);
			assert.equal(git(where.repo, ["show", "HEAD:CHANGES.md"]), "usage line added", "merged after the message");

			const limits = await cell(
				session.root,
				[
					"try:",
					'    await send("reviewer-a", "x" * 16385)',
					"except Exception as error:",
					'    print("size:", error)',
					"outcomes = []",
					"for i in range(4):",
					"    try:",
					'        outcomes.append(await send("reviewer-a", f"note {i}"))',
					"    except Exception as error:",
					"        outcomes.append(str(error))",
					'print("fourth:", outcomes[-1])',
				].join("\n"),
			);
			assert.match(limits, /size: Agent message is too long: 16385 chars exceeds 16384/);
			assert.match(limits, /fourth: Agent message rate limit exceeded: 3 messages, then one per 1 s/);
			await settled(session, session.root, ["reviewer-a"]);
			await session.root.waitForIdle(context);
		} finally {
			await session.close();
		}
	});
});
