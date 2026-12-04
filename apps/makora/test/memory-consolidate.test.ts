import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { openApp } from "../src/app.ts";
import { dreamWorkerCommand } from "../src/memory/commands.ts";
import { type DreamDeps, dreamRow, runDream, startDream } from "../src/memory/dream.ts";
import { dreamWaiting } from "../src/memory/dream-consolidate.ts";
import {
	DREAMER_PROMPT,
	pairMessage,
	parseLabel,
	type RelationOdds,
	relationOdds,
	shouldEscalate,
} from "../src/memory/dreamer.ts";
import type { EmbedConfig } from "../src/memory/embed.ts";
import { type SaveRequest, saveClaim } from "../src/memory/save.ts";
import { type ClaimRow, type MemoryStore, memoryPath, openMemory, selectClaims } from "../src/memory/store.ts";

// A stand-in for Ollama's /api/embed. Claims about the cache point one way, a claim about cache files points close to
// them (cosine 0.8), claims about titles another way, everything else a third.
function fakeVector(text: string): number[] {
	if (/cache files/i.test(text)) return [0.8, 0.6, 0];
	if (/cache/i.test(text)) return [1, 0, 0];
	if (/title/i.test(text)) return [0, 1, 0];
	return [0, 0, 1];
}

let server: Server;
let embed: EmbedConfig;
before(async () => {
	server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			const { input } = JSON.parse(body) as { input: string[] };
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ embeddings: input.map(fakeVector) }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	embed = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: "fake-embed" };
});
after(() => server.close());

const DAY = 86_400_000;

/** A home with a memory holding one project and one session with a user turn to quote. */
let home: string;
let store: MemoryStore;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "makora-consolidate-"));
	store = openMemory(memoryPath(home));
	store.db.exec(`INSERT INTO projects VALUES ('p', 'demo');
		INSERT INTO sessions (id, project, cwd, created_at, updated_at) VALUES ('s1', 'p', '/r', 1, 1), ('s2', 'p', '/r', 1, 1);
		INSERT INTO episodes (session, conversation, entry, role, text, hash) VALUES
			('s1', '1', '1', 'user', 'We keep the cache in ~/.cache/demo and never in the repo.', 'h')`);
});
afterEach(() => {
	store.close();
	rmSync(home, { recursive: true, force: true });
});

function save(statement: string, at: number, more: Partial<SaveRequest> & { session?: string } = {}): number {
	const { session = "s1", ...request } = more;
	return saveClaim(
		store,
		{
			statement,
			kind: "fact",
			subject: "Cache",
			scope: "project",
			quote: undefined,
			files: [],
			saidByUser: false,
			userAsked: false,
			...request,
		},
		{ project: "p", session, commit: "", now: at },
	).id;
}

/** Run a consolidation with `label` answering each pair; returns the dream's report and the messages it was asked. */
async function consolidate(
	label: (message: string) => string,
	options: {
		readonly embed?: EmbedConfig | undefined;
		/** The dreamer's odds for each pair. */
		readonly odds?: (message: string) => RelationOdds;
		/** The stronger model's label for a pair the dreamer's odds send to it. */
		readonly escalate?: (message: string) => string;
	} = {},
): Promise<{ report: string; asked: string[]; escalated: string[]; cost: number }> {
	const escalated: string[] = [];
	const asked: string[] = [];
	const start = startDream(store, home, {
		project: { id: "p", name: "demo" },
		cwd: "/r",
		budgetUsd: 1,
		kind: "consolidate",
		model: "ollama/fake",
	});
	assert.equal(start.kind, "started");
	const id = start.kind === "started" ? start.id : 0;
	const deps: DreamDeps = {
		home,
		sessionsDir: join(home, "sessions"),
		work: {
			kind: "consolidate",
			labeler: async (message) => {
				asked.push(message);
				const odds = options.odds?.(message);
				return {
					text: label(message),
					usage: { cost: 0, input: 1, output: 1 },
					...(odds === undefined ? {} : { odds }),
				};
			},
			...(options.escalate === undefined
				? {}
				: {
						escalate: {
							name: "judge-model",
							labeler: async (message: string) => {
								escalated.push(message);
								return { text: options.escalate!(message), usage: { cost: 0.01, input: 1, output: 1 } };
							},
						},
					}),
		},
		embed: "embed" in options ? options.embed : embed,
		log: () => {},
	};
	const status = await runDream(store, id, deps);
	const dream = dreamRow(store, id)!;
	assert.equal(status, "completed", dream.error ?? "");
	return { report: dream.report!, asked, escalated, cost: dream.cost_usd };
}

function claim(id: number): ClaimRow {
	return selectClaims(store.db, "c.id = ?", id)[0]!;
}

const reply = (relation: string, reason = "because") => JSON.stringify({ relation, reason });

describe("the dreamer's input", () => {
	it("renders a pair as the training data does, quotes found only", () => {
		const old = {
			kind: "decision" as const,
			source: "user" as const,
			createdAt: Date.UTC(2026, 0, 2),
			subject: "Cache",
			statement: "The cache lives in ~/.cache/demo.",
			quotes: ["We keep the cache in ~/.cache/demo"],
		};
		const next = {
			...old,
			kind: "fact" as const,
			source: "observed" as const,
			createdAt: Date.UTC(2026, 0, 3),
			quotes: [],
		};
		assert.equal(
			pairMessage(old, next, "a later session"),
			[
				'OLD (decision, user said, 2026-01-02, subject "Cache"): The cache lives in ~/.cache/demo.',
				'  quote: "We keep the cache in ~/.cache/demo"',
				"",
				"NEW, from a later session:",
				'NEW (fact, observed, 2026-01-03, subject "Cache"): The cache lives in ~/.cache/demo.',
			].join("\n"),
		);
		assert.ok(DREAMER_PROMPT.startsWith("You keep a coding project's memory."));
		assert.ok(
			DREAMER_PROMPT.endsWith('Reply with JSON: {"relation": "...", "reason": "<one sentence, at most 25 words>"}.'),
		);
	});

	it("reads the relations' odds at the token that starts the answer, as Ollama reports them", () => {
		// The tokens Ollama 0.40 gave makora's dreamer for a pair the teacher called refines.
		const tokens = [
			{ token: '{"' },
			{ token: "relation" },
			{ token: '":' },
			{ token: ' "' },
			{
				token: "up",
				top_logprobs: [
					{ token: "up", logprob: -0.192 },
					{ token: "ref", logprob: -2.41 },
					{ token: "distinct", logprob: -2.78 },
					{ token: "same", logprob: -4.41 },
					{ token: "re", logprob: -5.48 },
					{ token: "update", logprob: -6.26 },
				],
			},
			{ token: "dates" },
		];
		const odds = relationOdds(tokens)!;
		assert.ok(Math.abs(odds.updates! - (Math.exp(-0.192) + Math.exp(-6.26))) < 1e-9);
		assert.ok(Math.abs(odds.refines! - (Math.exp(-2.41) + Math.exp(-5.48))) < 1e-9);
		assert.equal(odds.contradicts, undefined);
		assert.equal(shouldEscalate(odds), true);
		assert.equal(shouldEscalate({ distinct: 0.99, updates: 0.01 }), false);
		assert.equal(shouldEscalate(undefined), false, "a dreamer without odds never escalates");
		assert.equal(relationOdds([{ token: '{"reason": "x"}' }]), undefined);
		// Ollama's output is wire input: an alternative without a number for its logprob is left out, not a crash.
		const broken = [
			...tokens.slice(0, 4),
			{ token: "up", top_logprobs: [{ token: "up" }, { token: "ref", logprob: -1 }] },
		];
		assert.deepEqual(relationOdds(broken as never), { refines: Math.exp(-1) });
	});

	it("parses a label, fenced or bare, and calls anything else unparsed", () => {
		assert.deepEqual(parseLabel('{"relation": "same", "reason": "r"}'), {
			kind: "label",
			relation: "same",
			reason: "r",
		});
		assert.deepEqual(parseLabel('```json\n{"relation": "updates"}\n```'), {
			kind: "label",
			relation: "updates",
			reason: "",
		});
		assert.equal(parseLabel('{"relation": "maybe"}').kind, "unparsed");
		assert.equal(parseLabel("same").kind, "unparsed");
	});
});

describe("a consolidation dream", () => {
	it("merges a claim saying the same as an older one into it, keeping its evidence on its own row", async () => {
		const old = save("The cache lives in ~/.cache/demo.", DAY, {
			saidByUser: true,
			quote: "We keep the cache in ~/.cache/demo",
		});
		const titles = save("Session titles come from the first line.", 2 * DAY, { subject: "Titles" });
		const next = save("The cache is kept in ~/.cache/demo.", 3 * DAY, { session: "s2", quote: "We keep the cache" });
		const { report, asked } = await consolidate((message) =>
			reply(message.includes("is kept in") ? "same" : "distinct"),
		);
		// The oldest has no older claim; the titles claim is not similar enough to the cache claim to be asked about.
		assert.equal(asked.length, 1);
		assert.match(
			asked[0]!,
			/^OLD \(fact, user said, 1970-01-02, subject "Cache"\): The cache lives in ~\/.cache\/demo\.\n {2}quote: "We keep the cache in ~\/.cache\/demo"\n\nNEW, from a later session:\nNEW \(fact, observed, /,
		);
		assert.deepEqual([claim(next).status, claim(next).mergedInto, claim(next).mergeKind], ["merged", old, "same"]);
		assert.equal(claim(old).status, "proposed");
		const evidence = store.db
			.prepare(
				"SELECT v.claim FROM evidence ev JOIN claim_versions v ON v.id = ev.version WHERE ev.quote = 'We keep the cache'",
			)
			.get() as { claim: number };
		assert.equal(evidence.claim, next);
		assert.ok([old, titles, next].every((id) => claim(id).consolidatedAt !== null));
		assert.match(report, /Consolidated 3 claim\(s\) with ollama\/fake: 1 same/);
	});

	it("records a more precise claim as refining the older one", async () => {
		const old = save("The cache lives in ~/.cache.", DAY);
		const next = save("The cache lives in ~/.cache/demo, never in the repo.", 2 * DAY);
		await consolidate(() => reply("refines"));
		assert.deepEqual([claim(next).status, claim(next).mergedInto, claim(next).mergeKind], ["merged", old, "refines"]);
	});

	it("marks an updated claim possibly outdated, pointing at the newer one, and keeps both", async () => {
		const old = save("The cache lives in /tmp.", DAY);
		const next = save("The cache moved to ~/.cache/demo.", 2 * DAY, { session: "s2" });
		await consolidate(() => reply("updates"));
		assert.deepEqual([claim(old).status, claim(old).supersededBy], ["possibly-outdated", next]);
		assert.equal(claim(next).status, "proposed");
	});

	it("opens a conflict for a contradiction and changes neither claim", async () => {
		const old = save("The cache lives in /tmp.", DAY);
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		await consolidate(() => reply("contradicts", "two cache locations"));
		const conflicts = store.db.prepare("SELECT claim, other, reason FROM conflicts").all();
		assert.deepEqual(
			conflicts.map((row) => ({ ...row })),
			[{ claim: old, other: next, reason: "two cache locations" }],
		);
		assert.deepEqual([claim(old).status, claim(next).status], ["proposed", "proposed"]);
	});

	it("never lets an observed claim update what the user said: it opens a conflict instead", async () => {
		const old = save("The cache lives in /tmp.", DAY, { saidByUser: true });
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		const { report } = await consolidate(() => reply("updates", "moved"));
		assert.equal(claim(old).status, "proposed");
		assert.equal(claim(old).supersededBy, null);
		const conflicts = store.db.prepare("SELECT claim, other, reason FROM conflicts").all();
		assert.deepEqual(
			conflicts.map((row) => ({ ...row })),
			[{ claim: old, other: next, reason: "The user said the older claim; the newer one was only observed. moved" }],
		);
		assert.match(report, /the user said the older one/);
	});

	it("applies every pair's label: merges into the same claim and marks the updated one outdated by it", async () => {
		const first = save("The cache lives in /tmp.", DAY);
		const second = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		const next = save("The cache lives in ~/.cache/demo, said again.", 3 * DAY);
		const { report } = await consolidate((message) => {
			if (!message.includes("said again")) return reply("distinct");
			return reply(message.includes("OLD (fact, observed, 1970-01-02") ? "updates" : "same");
		});
		assert.deepEqual([claim(next).mergedInto, claim(next).mergeKind], [second, "same"]);
		assert.deepEqual([claim(first).status, claim(first).supersededBy], ["possibly-outdated", second]);
		assert.match(report, new RegExp(`#${next} "[^"]*": same as #${second}, merged into it; updates #${first}`));
	});

	it("opens a conflict for each contradicted claim with the claim that stays live, and keeps the trust rule per pair", async () => {
		const said = save("The cache lives in /tmp.", DAY, { saidByUser: true });
		const other = save("The cache lives in /var/cache.", DAY + 1);
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		await consolidate((message) => {
			if (!message.includes("~/.cache/demo")) return reply("distinct");
			return reply(message.includes("/tmp") ? "updates" : "contradicts", "two locations");
		});
		assert.deepEqual(
			[claim(said).status, claim(said).supersededBy],
			["proposed", null],
			"an observed claim updates nothing the user said",
		);
		const conflicts = store.db.prepare("SELECT claim, other FROM conflicts ORDER BY claim").all();
		assert.deepEqual(
			conflicts.map((row) => ({ ...row })),
			[
				{ claim: said, other: next },
				{ claim: other, other: next },
			],
		);
	});

	it("sends a pair whose odds say it may be a change to the stronger model, and applies its label", async () => {
		const old = save("The cache lives in /tmp.", DAY);
		const next = save("The cache moved to ~/.cache/demo.", 2 * DAY, { session: "s2" });
		const { report, escalated, cost } = await consolidate(() => reply("distinct"), {
			odds: () => ({ distinct: 0.9, updates: 0.08 }),
			escalate: () => reply("updates", "it moved"),
		});
		assert.equal(escalated.length, 1);
		assert.deepEqual([claim(old).status, claim(old).supersededBy], ["possibly-outdated", next]);
		assert.match(report, /labelled again by judge-model \(1\):\n- #\d+ vs #\d+: distinct → updates/);
		assert.equal(cost, 0.01, "the stronger model's spend counts against the dream's budget");
	});

	it("keeps the dreamer's label when its odds of a change are low, without asking the stronger model", async () => {
		const old = save("The cache lives in /tmp.", DAY);
		save("Cache files are named by hash.", 2 * DAY);
		const { escalated } = await consolidate(() => reply("distinct"), {
			odds: () => ({ distinct: 0.99, updates: 0.005, contradicts: 0.005 }),
			escalate: () => reply("updates"),
		});
		assert.deepEqual(escalated, []);
		assert.equal(claim(old).status, "proposed");
	});

	it("lists the project's unused claims in its report", async () => {
		const unused = save("The cache lives in /tmp.", DAY);
		const { report } = await consolidate(() => reply("distinct"));
		assert.match(
			report,
			new RegExp(
				`Unused: observed, unconfirmed, and read by no session in 90 days[^\\n]*\\(1\\):\\n- #${unused} "The cache lives in /tmp\\."`,
			),
		);
	});

	it("moves a distinct claim next to a very close one under its subject", async () => {
		const old = save("The cache lives in ~/.cache/demo.", DAY);
		const next = save("Cache files are named by hash.", 2 * DAY, { subject: "Naming" });
		const { report } = await consolidate(() => reply("distinct"));
		assert.equal(claim(next).subject, claim(old).subject);
		assert.equal(claim(next).status, "proposed");
		assert.match(report, /moved to "Cache" next to #/);
	});

	it("counts a label it cannot parse as distinct, and says so", async () => {
		save("The cache lives in /tmp.", DAY);
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		const { report } = await consolidate(() => "I think they are the same");
		assert.deepEqual([claim(next).status, claim(next).mergedInto], ["proposed", null]);
		assert.match(
			report,
			/Labels that did not parse, counted as distinct \(1\):\n- #\d+ vs #\d+: "I think they are the same"/,
		);
	});

	it("ranks candidates by words without embeddings, and says so", async () => {
		const old = save("The cache lives in /tmp.", DAY);
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		const { report } = await consolidate(() => reply("same"), { embed: undefined });
		assert.equal(claim(next).mergedInto, old);
		assert.match(report, /ranked by words, not meaning: embeddings are off/);
	});

	it("has nothing to do when every claim is consolidated", async () => {
		save("The cache lives in /tmp.", DAY);
		assert.equal(dreamWaiting(store, "p"), true);
		await consolidate(() => reply("distinct"));
		assert.equal(dreamWaiting(store, "p"), false);
		const { report, asked } = await consolidate(() => reply("distinct"));
		assert.equal(asked.length, 0);
		assert.match(report, /No saved claim waits/);
	});
});

describe("a consolidation on a registry model", () => {
	it("labels with makora's model registry and records what it spent", async () => {
		const app = openApp(home, true);
		// Embeddings from the stand-in, never from an Ollama this machine may run.
		app.settings.setMemory({ ollamaUrl: embed.url });
		save("The cache lives in ~/.cache/demo.", DAY);
		const next = save("The cache lives in ~/.cache/demo.", 2 * DAY);
		// The worker `makora dream` would spawn runs here, in this process.
		const started = startDream(store, home, {
			project: { id: "p", name: "demo" },
			cwd: "/r",
			budgetUsd: 1,
			kind: "consolidate",
			model: "faux/faux-1",
		});
		const id = started.kind === "started" ? started.id : 0;
		assert.equal(await dreamWorkerCommand(app, id), 0);
		const done = dreamRow(store, id)!;
		assert.equal(done.status, "completed", done.error ?? "");
		assert.ok(done.cost_usd > 0);
		assert.equal(claim(next).mergeKind, "same");
	});
});
