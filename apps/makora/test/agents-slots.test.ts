import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentUnreachable, admitInput, identityOf } from "../src/agents/family.ts";
import { cell, context, guarded, lastResult, open, records, settled, until, workspace } from "./fixtures/agents.ts";

describe("subagents", () => {
	it("queue a woken child for a running slot like a first run, and stop a woken run past its minutes", async () => {
		const where = workspace({ agents: { maxRunning: 1 } });
		const session = await open(where);
		try {
			const quick = '```python\nprint("first run")\n```';
			await cell(
				session.root,
				`await spawn("sleepy", ${JSON.stringify(quick)}, mode="review", budget={"minutes": 0.05})`,
			);
			const first = (await settled(session, session.root, ["sleepy"])).sleepy!;
			assert.ok(first.state.kind === "done");
			const firstAt = first.state.at;

			const slow = '```python\nprint((await bash("sleep 8; echo blocked")).output.strip())\n```';
			await cell(session.root, `await spawn("blocker", ${JSON.stringify(slow)}, mode="review")`);
			await until("the blocker to hold the slot", async () =>
				(await records(session, session.root.id)).blocker?.state.kind === "running" ? true : undefined,
			);
			assert.match(await cell(session.root, 'print(await send("sleepy", "once more"))'), /'status': 'delivered'/);
			const waiting = await records(session, session.root.id);
			assert.deepEqual([waiting.sleepy?.state.kind, waiting.blocker?.state.kind], ["queued", "running"]);
			let ranBeforeTheSlotFreed = false;
			await until("the woken run's result", async () => {
				const children = await records(session, session.root.id);
				const { sleepy, blocker } = children;
				if (sleepy?.state.kind === "running" && blocker?.state.kind === "running") ranBeforeTheSlotFreed = true;
				return sleepy?.state.kind === "done" && sleepy.state.at > firstAt ? true : undefined;
			});
			assert.equal(ranBeforeTheSlotFreed, false, "the woken child waited for the blocker's slot");

			const child = (await session.harness.conversation(first.conversationId, context))!;
			await session.submit(
				child,
				'```python\nprint((await bash("sleep 10; echo late")).output.strip())\n```',
				context,
			);
			const stopped = await until("the woken run to time out", async () => {
				const state = (await records(session, session.root.id)).sleepy?.state;
				return state?.kind === "stopped" ? state : undefined;
			});
			assert.deepEqual([stopped.reason, stopped.detail], ["time", "0.05 minutes passed"]);
		} finally {
			await session.close();
		}
	});

	it("queue a child for a running slot again after a first run that waited for one", async () => {
		const where = workspace({ agents: { maxRunning: 1 } });
		const session = await open(where);
		try {
			await cell(session.root, 'await spawn("blocker", "doze", mode="review")');
			await until("the blocker to run", async () =>
				(await records(session, session.root.id)).blocker?.state.kind === "running" ? true : undefined,
			);
			await cell(session.root, 'await spawn("twice", "review", mode="review")');
			assert.equal((await records(session, session.root.id)).twice?.state.kind, "queued");
			await cell(session.root, 'await stop("blocker")');
			const first = (await settled(session, session.root, ["twice"])).twice!;
			assert.ok(first.state.kind === "done");

			await cell(session.root, 'await spawn("again", "doze", mode="review")');
			await until("the second blocker to run", async () =>
				(await records(session, session.root.id)).again?.state.kind === "running" ? true : undefined,
			);
			assert.match(await cell(session.root, 'print(await send("twice", "once more"))'), /'status': 'delivered'/);
			assert.equal((await records(session, session.root.id)).twice?.state.kind, "queued");
			await cell(session.root, 'await stop("again")');
			const firstAt = first.state.at;
			await until(
				"the woken run's result",
				async () => {
					const state = (await records(session, session.root.id)).twice?.state;
					return state?.kind === "done" && state.at > firstAt ? true : undefined;
				},
				20_000,
			);
		} finally {
			await session.close();
		}
	});

	it("stop a child past its minutes or its usd with that reason, refuse a spawn at depth 3, and queue a fifth child", async () => {
		const where = workspace();
		const session = await open(where);
		try {
			const slow = '```python\nprint((await bash("sleep 10; echo late")).output.strip())\n```';
			await cell(
				session.root,
				[
					`await spawn("timed", ${JSON.stringify(slow)}, mode="review", budget={"minutes": 0.02})`,
					'await spawn("money", "python", mode="review", budget={"usd": 0.0001})',
					'await spawn("nester", "nest", mode="review")',
				].join("\n"),
			);
			const done = await settled(session, session.root, ["timed", "money", "nester"]);
			assert.deepEqual(done.timed?.state.kind === "stopped" && [done.timed.state.reason, done.timed.state.detail], [
				"time",
				"0.02 minutes passed",
			]);
			assert.ok(
				done.money?.state.kind === "stopped" && done.money.state.reason === "cost",
				JSON.stringify(done.money),
			);
			assert.match(done.money.state.detail ?? "", /^spent \$\d+\.\d{4} of \$0\.0001$/);
			const money = await session.harness.conversation(done.money.conversationId, context);
			const cells = (await money!.entries({}, 100, undefined, context)).items.filter(
				(entry) => entry.model?.[0]?.role === "toolResult",
			);
			assert.equal(cells.length, 1, "no request after the round that went over");

			// A child stopped for cost takes no more input; one stopped for time only from its parent or the user.
			assert.match(
				await cell(session.root, guarded('print(await send("money", "carry on"))')),
				/error: money was stopped for cost/,
			);
			const timed = (await session.harness.conversation(done.timed!.conversationId, context))!;
			const timedSelf = await identityOf(session.harness, timed.id, context);
			await assert.rejects(
				session.harness.commit(
					(tx) =>
						admitInput(
							tx,
							{ handle: timed, self: timedSelf },
							{ content: "from a sibling", requestId: "sibling-wake", from: "sibling" },
							"steer",
						),
					context,
				),
				(error) => error instanceof AgentUnreachable && /only its parent or the user/.test(error.message),
			);
			assert.match(
				await cell(session.root, 'print(await send("timed", "one more turn"))'),
				/'to': 'timed', 'status': 'delivered'/,
			);
			await settled(session, session.root, ["timed"]);

			const nester = done.nester!;
			assert.equal(nester.state.kind, "done");
			const grandchild = (await records(session, nester.conversationId)).grandchild!;
			assert.equal(grandchild.depth, 2);
			assert.equal(grandchild.state.kind, "done");
			const deep = await session.harness.conversation(grandchild.conversationId, context);
			const refused = await lastResult(deep!, "python");
			assert.match(refused, /^refused: Tool spawn is not available/);
			assert.equal(Object.keys(await records(session, grandchild.conversationId)).length, 0);

			await cell(session.root, 'for i in range(1, 6):\n    await spawn(f"slow-{i}", "slow", mode="review")');
			const names = ["slow-1", "slow-2", "slow-3", "slow-4", "slow-5"];
			let queuedWhileFull = false;
			let startedBeforeAnyDone = false;
			let queuedName: string | undefined;
			await until("five slow children to finish", async () => {
				const children = await records(session, session.root.id);
				const kinds = names.map((name) => children[name]?.state.kind);
				const running = kinds.filter((kind) => kind === "running").length;
				const queued = names.filter((name) => children[name]?.state.kind === "queued");
				if (queued.length === 1 && running === 4) {
					queuedWhileFull = true;
					queuedName = queued[0];
				}
				if (queuedName !== undefined && children[queuedName]?.state.kind === "running" && !kinds.includes("done")) {
					startedBeforeAnyDone = true;
				}
				return kinds.every((kind) => kind === "done") ? true : undefined;
			});
			assert.ok(queuedWhileFull, "a fifth child queued while four ran");
			assert.equal(startedBeforeAnyDone, false, "the queued child started only once another finished");
		} finally {
			await session.close();
		}
	});
});
