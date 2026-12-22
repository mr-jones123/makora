import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { removeRow } from "../src/tui/agent-actions.ts";
import { loadAgents } from "../src/tui/agents.ts";
import { dashboardRows } from "../src/tui/dashboard.ts";
import {
	anchorEnded,
	approval,
	cell,
	context,
	git,
	guarded,
	lastResult,
	open,
	records,
	settled,
	setupCommand,
	until,
	workspace,
	writeSettings,
} from "./fixtures/agents.ts";
import { writeSettings as writeHomeSettings } from "./fixtures/settings.ts";

describe("subagents when something goes wrong", () => {
	it("refuse to merge into an unfinished merge or rebase, and report a failing merge hook as an error", async () => {
		const where = workspace();
		const session = await open(where);
		const repo = (args: readonly string[]) =>
			git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args]);
		try {
			await cell(session.root, 'await spawn("writer", "write-change", mode="write")');
			await settled(session, session.root, ["writer"]);
			const merge = guarded('print(await merge("writer"))');

			// The user's own merge, stopped on a conflict, with their resolution typed in.
			const readme = join(where.repo, "README.md");
			repo(["checkout", "-qb", "side"]);
			writeFileSync(readme, "# side\n");
			repo(["commit", "-qam", "side"]);
			repo(["checkout", "-q", "main"]);
			writeFileSync(readme, "# main\n");
			repo(["commit", "-qam", "main"]);
			assert.throws(() => repo(["merge", "-q", "side"]), "the user's merge stops on a conflict");
			writeFileSync(readme, "# resolved by the user\n");
			const theirs = repo(["rev-parse", "MERGE_HEAD"]);
			assert.match(await cell(session.root, merge), /error: .*has a merge in progress/);
			assert.equal(readFileSync(readme, "utf8"), "# resolved by the user\n", "the user's resolution survives");
			assert.equal(repo(["rev-parse", "MERGE_HEAD"]), theirs, "the user's merge is still in progress");
			repo(["commit", "-qam", "merge side"]);

			const rebasing = resolve(where.repo, repo(["rev-parse", "--git-path", "rebase-merge"]));
			mkdirSync(rebasing);
			const head = repo(["rev-parse", "HEAD"]);
			assert.match(await cell(session.root, merge), /error: .*has a rebase in progress/);
			assert.equal(repo(["rev-parse", "HEAD"]), head, "nothing landed in the rebase");
			rmSync(rebasing, { recursive: true });

			const hook = join(where.repo, ".git", "hooks", "pre-merge-commit");
			writeFileSync(hook, "#!/bin/sh\necho no merges today >&2\nexit 1\n", { mode: 0o755 });
			const failed = await cell(session.root, merge);
			assert.match(failed, /error: [\s\S]*no merges today/);
			assert.doesNotMatch(failed, /conflicts/);
			assert.throws(() => repo(["rev-parse", "-q", "--verify", "MERGE_HEAD"]), "the failed merge was aborted");
			assert.equal(repo(["status", "--porcelain"]), "");
			assert.equal(repo(["rev-parse", "HEAD"]), head);
			assert.equal((await records(session, session.root.id)).writer?.state.kind, "done");
			rmSync(hook);
			assert.match(await cell(session.root, merge), /'merged': True/);
		} finally {
			await session.close();
		}
	});

	it("finish a write child despite the repository's commit hook and signing, and free the slot of one whose worktree cannot be added", async () => {
		const where = workspace();
		writeSettings(where, { maxRunning: 1 });
		writeFileSync(join(where.repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		git(where.repo, ["config", "commit.gpgsign", "true"]);
		git(where.repo, ["config", "gpg.program", "false"]);
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("writer", "write-change", mode="write")');
			const writer = (await settled(session, session.root, ["writer"])).writer!;
			assert.ok(writer.state.kind === "done" && writer.state.result.mode === "write", JSON.stringify(writer.state));
			assert.equal(git(where.repo, ["show", `${writer.state.result.headCommit}:CHANGES.md`]), "writer was here");

			const blocker = join(where.home, "blocker");
			writeFileSync(blocker, "");
			writeHomeSettings(where.home, {
				worktrees: { review: where.review, write: join(blocker, "write") },
				agents: { maxRunning: 1 },
			});
			await cell(
				session.root,
				'await spawn("blocked", "write-change", mode="write")\nawait spawn("after", "review", mode="review")',
			);
			const done = await settled(session, session.root, ["blocked", "after"]);
			const blocked = done.blocked!;
			assert.ok(blocked.state.kind === "stopped" && blocked.state.reason === "error", JSON.stringify(blocked.state));
			assert.match(blocked.state.detail ?? "", /^could not add its worktree: /);
			assert.equal(done.after?.state.kind, "done", "the slot went to the next child");
		} finally {
			await session.close();
		}
	});

	it("kill a setup whose child is removed, keep that child removed, and time out a setup that runs too long", async () => {
		const where = workspace();
		const finished = join(where.home, "finished");
		const command = `echo started > STARTED; sleep 3 && touch '${finished}'; exit 1`;
		setupCommand(where, command);
		writeSettings(where, { maxRunning: 1, approvedSetups: [approval(where, command)] });
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("doomed", "review", mode="review")');
			const doomed = (await records(session, session.root.id)).doomed!;
			assert.ok(doomed.worktree.kind === "worktree");
			const started = join(doomed.worktree.root, "STARTED");
			await until("the setup to start", async () => (existsSync(started) ? true : undefined));
			assert.match(await cell(session.root, 'print(await remove("doomed"))'), /'removed': \['doomed'\]/);
			await anchorEnded(session, session.root, "doomed");
			assert.equal((await records(session, session.root.id)).doomed?.state.kind, "removed", "it stays removed");

			writeSettings(where, { maxRunning: 1, setupTimeoutMinutes: 0.02, approvedSetups: [approval(where, command)] });
			await cell(session.root, 'await spawn("stuck", "review", mode="review")');
			const stuck = (await settled(session, session.root, ["stuck"])).stuck!;
			assert.deepEqual(stuck.state.kind === "stopped" && [stuck.state.reason, stuck.state.detail], [
				"error",
				"worktree setup timed out after 0.02 minutes",
			]);
			await sleep(3_500);
			assert.equal(existsSync(finished), false, "neither setup ran to its end");
		} finally {
			await session.close();
		}
	});

	it("commit a stopped write child's work to its branch, and say so before removing it", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const task =
				'```python\nawait write("DRAFT.md", "half done\\n")\nprint((await bash("sleep 600", yield_after=None)).output)\n```';
			await cell(session.root, `await spawn("drafter", ${JSON.stringify(task)}, mode="write")`);
			const drafter = (await records(session, session.root.id)).drafter!;
			assert.ok(drafter.worktree.kind === "worktree" && drafter.worktree.branch !== undefined);
			const { root, branch, baseCommit } = drafter.worktree;
			await until("the draft", async () => (existsSync(join(root, "DRAFT.md")) ? true : undefined));
			await cell(session.root, 'await stop("drafter")');
			const head = await until("the draft to be committed", async () => {
				const current = git(where.repo, ["rev-parse", branch]);
				return current === baseCommit ? undefined : current;
			});
			assert.equal(git(where.repo, ["show", `${head}:DRAFT.md`]), "half done");
			await until("the folder to be deleted", async () => (existsSync(root) ? undefined : true));
			assert.equal(git(where.repo, ["worktree", "list"]).split("\n").length, 1, "git forgot the worktree");

			const snapshot = await loadAgents(session.harness, session.root.id, context);
			const row = dashboardRows(snapshot.facts, Date.now()).find((each) => each.facts.name === "drafter")!;
			let asked = "";
			const confirm = async (title: string, _action: string, detail?: string) => {
				asked = `${title} ${detail}`;
				return true;
			};
			const outcome = await removeRow({ session, confirm }, row, snapshot.facts);
			assert.match(asked, new RegExp(`Keeps its branch ${branch} with all its work`));
			assert.match(asked, /deletes its worktree .* and the files git ignores there/);
			assert.equal(outcome.note, "Removed drafter.");
			assert.equal(existsSync(root), false);
			assert.equal(git(where.repo, ["show", `${branch}:DRAFT.md`]), "half done", "the branch keeps the work");
		} finally {
			await session.close();
		}
	});

	it("block a follow-up's cell with the output of a setup command that fails in the re-added worktree", async () => {
		const where = workspace();
		const flag = join(where.home, "fail-setup");
		const command = `test -f '${flag}' && { echo broken >&2; exit 4; }; echo ok`;
		setupCommand(where, command);
		writeSettings(where, { approvedSetups: [approval(where, command)] });
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("again", "review", mode="review")');
			const first = (await settled(session, session.root, ["again"])).again!;
			assert.ok(first.state.kind === "done");
			const firstAt = first.state.at;
			writeFileSync(flag, "");
			const child = (await session.harness.conversation(first.conversationId, context))!;
			await session.submit(child, '```python\nprint("ran")\n```', context);
			await until("the follow-up's result", async () => {
				const state = (await records(session, session.root.id)).again?.state;
				return state?.kind === "done" && state.at > firstAt ? true : undefined;
			});
			const blocked = await lastResult(child, "python");
			assert.match(
				blocked,
				/worktree setup failed; this cell did not run, the next one will\n\$ test -f [\s\S]*broken/,
			);
		} finally {
			await session.close();
		}
	});

	it("record a finished child as done and say so when its worktree folder cannot be deleted", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			// A locked worktree needs a second --force to go, which makora never gives.
			const task =
				'```python\nawait write("WORK.md", "kept\\n")\nprint((await bash("git worktree lock .")).exit_code)\n```';
			await cell(session.root, `await spawn("locked", ${JSON.stringify(task)}, mode="write")`);
			const locked = (await settled(session, session.root, ["locked"])).locked!;
			assert.ok(locked.worktree.kind === "worktree" && locked.worktree.branch !== undefined);
			assert.ok(locked.state.kind === "done" && locked.state.result.mode === "write", JSON.stringify(locked.state));
			assert.equal(git(where.repo, ["show", `${locked.worktree.branch}:WORK.md`]), "kept", "the work is committed");
			assert.ok(existsSync(locked.worktree.root), "the folder stays");
			const told = session.notices.map((notice) => notice.message).find((text) => text.startsWith("locked: "));
			assert.match(told ?? "", /^locked: could not delete its worktree .*: /);
			git(where.repo, ["worktree", "unlock", locked.worktree.root]);
		} finally {
			await session.close();
		}
	});

	it("remove a write child while its anchor is committing its work, the two git writes taking turns", async () => {
		const where = workspace();
		// A clean filter that sleeps holds the worktree's index.lock through the anchor's `git add`, longer than makora
		// waits for a lock another process holds, so only the per-repository queue lets the removal through.
		writeFileSync(join(where.repo, ".gitattributes"), "*.slow filter=slow\n");
		git(where.repo, ["add", ".gitattributes"]);
		git(where.repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "slow filter"]);
		git(where.repo, ["config", "filter.slow.clean", "sleep 5; cat"]);
		const session = await open(where);
		try {
			const task = '```python\nawait write("WORK.slow", "settling\\n")\n```';
			await cell(session.root, `await spawn("settler", ${JSON.stringify(task)}, mode="write")`);
			const settler = (await records(session, session.root.id)).settler!;
			assert.ok(settler.worktree.kind === "worktree" && settler.worktree.branch !== undefined);
			const { root, branch } = settler.worktree;
			const gitDir = await until("the worktree", async () =>
				existsSync(root) ? git(root, ["rev-parse", "--absolute-git-dir"]) : undefined,
			);
			await until("the anchor's commit to hold the index lock", async () =>
				existsSync(join(gitDir, "index.lock")) ? true : undefined,
			);

			const snapshot = await loadAgents(session.harness, session.root.id, context);
			const row = dashboardRows(snapshot.facts, Date.now()).find((each) => each.facts.name === "settler")!;
			const outcome = await removeRow({ session, confirm: async () => true }, row, snapshot.facts);
			assert.equal(outcome.note, "Removed settler.");
			assert.equal(existsSync(root), false, "the worktree is gone");
			assert.equal(git(where.repo, ["show", `${branch}:WORK.slow`]), "settling", "the branch holds the work");
			await anchorEnded(session, session.root, "settler");
			assert.equal((await records(session, session.root.id)).settler?.state.kind, "removed");
			assert.deepEqual(
				session.notices.filter((notice) => /failed|cut off/.test(notice.message)),
				[],
				"the anchor did not fail",
			);
		} finally {
			await session.close();
		}
	});
});
