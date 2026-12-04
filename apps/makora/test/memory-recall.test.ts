import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import type { EmbedConfig } from "../src/memory/embed.ts";
import { projectOf } from "../src/memory/project.ts";
import { RECALL_ENTRY, type RecallData, recallClaims, recallText } from "../src/memory/recall.ts";
import { type SaveRequest, saveClaim } from "../src/memory/save.ts";
import { embedPendingClaims } from "../src/memory/search.ts";
import { type MemoryStore, memoryPath, openMemory } from "../src/memory/store.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";

const context = BACKGROUND_CONTEXT;
const PROJECT = { id: "github.com/me/demo", name: "demo" };
// Nothing listens here: recall must not need Ollama when no claim has a vector.
const NO_OLLAMA: EmbedConfig = { url: "http://127.0.0.1:9", model: "fake-embed" };

function memory(file = ":memory:", project = PROJECT): MemoryStore {
	const store = openMemory(file);
	store.db.prepare("INSERT OR IGNORE INTO projects (id, name) VALUES (?, ?)").run(project.id, project.name);
	return store;
}

function save(
	store: MemoryStore,
	statement: string,
	more: Partial<SaveRequest> & { project?: string; at?: number } = {},
): number {
	const { project = PROJECT.id, at = 1, ...request } = more;
	return saveClaim(
		store,
		{
			statement,
			kind: "fact",
			subject: undefined,
			scope: "project",
			quote: undefined,
			files: [],
			saidByUser: false,
			userAsked: false,
			...request,
		},
		{ project, session: undefined, commit: "", now: at },
	).id;
}

const recall = (store: MemoryStore, message: string, exclude: number[] = [], embed = NO_OLLAMA) =>
	recallClaims(store, PROJECT, message, { exclude: new Set(exclude), embed, now: 5 });

describe("recall by words", () => {
	it("recalls a claim sharing two meaningful words with the message, never one sharing filler or one word", async () => {
		const store = memory();
		const tests = save(store, "Run the tests with npm test before pushing.");
		save(store, "The cache lives in ~/.cache/demo.");
		assert.deepEqual(
			(await recall(store, "How should I run the tests?")).map((claim) => claim.id),
			[tests],
		);
		assert.deepEqual(await recall(store, "the tests"), [], "one meaningful word is chance");
		assert.deepEqual(await recall(store, "should I do it with the one before?"), [], "filler words carry no topic");
		const reads = store.db.prepare("SELECT claim, at FROM reads").all();
		assert.deepEqual(
			reads.map((row) => ({ ...row })),
			[{ claim: tests, at: 5 }],
		);
		store.close();
	});

	it("recalls no unused claim: observed, older than 90 days, unread in that time", async () => {
		const store = memory();
		const tests = save(store, "Run the tests with npm test before pushing.");
		const day = 86_400_000;
		const late = (message: string, now: number) =>
			recallClaims(store, PROJECT, message, { exclude: new Set(), embed: NO_OLLAMA, now });
		assert.deepEqual(await late("How should I run the tests?", 100 * day), []);
		store.db.prepare("INSERT INTO reads (claim, at) VALUES (?, ?)").run(tests, 50 * day);
		assert.deepEqual(
			(await late("How should I run the tests?", 100 * day)).map((claim) => claim.id),
			[tests],
			"read within 90 days",
		);
		store.close();
	});

	it("leaves out claims the brief shows, and recalls at most three, the most shared first", async () => {
		const store = memory();
		const ids = [
			save(store, "Release builds keep notes of every change."),
			save(store, "Release builds run the full test suite."),
			save(store, "Release builds sign the binaries with the release key."),
			save(store, "Release builds upload the binaries and the notes."),
			save(store, "Release builds start from a tag."),
			save(store, "Release notes list every user-facing change."),
		];
		const recalled = await recall(store, "What do release builds do with the binaries?", [ids[3]!]);
		assert.equal(recalled.length, 3, "at most three");
		assert.equal(recalled[0]!.id, ids[2], "the claim sharing the most words first");
		assert.ok(!recalled.some((claim) => claim.id === ids[3]), "the brief's claim is left out");
		assert.ok(!recalled.some((claim) => claim.id === ids[5]), "one shared word is not enough");
		assert.match(recallText(recalled), /^\[memory\] Claims from earlier sessions[^\n]*\n- Release builds sign/);
		store.close();
	});
});

describe("recall by meaning", () => {
	let server: Server;
	let embed: EmbedConfig;
	before(async () => {
		// Texts about caching point one way, everything else another.
		server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				const { input } = JSON.parse(body) as { input: string[] };
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({ embeddings: input.map((text) => (/cach/i.test(text) ? [1, 0, 0] : [0, 1, 0])) }),
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		embed = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: "fake-embed" };
	});
	after(() => server.close());

	it("recalls a claim close in meaning without shared words, and not a far one", async () => {
		const store = memory();
		const cache = save(store, "The cache lives in ~/.cache/demo.");
		save(store, "Session titles come from the first line.");
		await embedPendingClaims(store, embed);
		const recalled = await recall(store, "Where do cached artifacts go?", [], embed);
		assert.deepEqual(
			recalled.map((claim) => claim.id),
			[cache],
		);
		store.close();
	});
});

describe("recall in a session", () => {
	it("places the claims that bear on a message just before it, not those of the brief, and none with recall off", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-recall-")));
		const repo = join(root, "repo");
		mkdirSync(repo);
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const app = openApp(join(root, "home"), true);
		const project = await projectOf(repo);
		const store = memory(memoryPath(app.paths.home), project);
		// Twelve things the user said fill the brief; the observed claim about tests is left to recall.
		for (let index = 0; index < 12; index++)
			save(store, `House rule ${index}.`, { project: project.id, saidByUser: true });
		const tests = save(store, "Run the tests with npm test before pushing.", { project: project.id, at: Date.now() });
		store.close();

		const session = await openSession(app, createSession(app.paths.sessions, repo), {}, context);
		await (await session.submit(session.root, "How do I run the tests here?", context))?.wait(context);
		const kinds = (await session.root.entries({ order: "ascending" }, 50, undefined, context)).items;
		const recallAt = kinds.findIndex((entry) => entry.kind === RECALL_ENTRY);
		assert.ok(recallAt >= 0, "a recall entry");
		assert.equal(kinds[recallAt + 1]?.kind, "pi.user", "right before the user's message");
		assert.deepEqual((kinds[recallAt]!.data as RecallData).claims, [tests]);
		await session.close();

		const copied = openMemory(memoryPath(app.paths.home));
		const memoryEcho = copied.db.prepare("SELECT count(*) AS n FROM episodes WHERE text LIKE '[memory]%'").get() as {
			n: number;
		};
		copied.close();
		assert.equal(memoryEcho.n, 0, "a recall is not copied back into memory as something said");

		writeFileSync(join(app.paths.home, "settings.json"), JSON.stringify({ memory: { recall: false } }));
		const quiet = await openSession(
			openApp(app.paths.home, true),
			createSession(app.paths.sessions, repo),
			{},
			context,
		);
		await (await quiet.submit(quiet.root, "How do I run the tests here?", context))?.wait(context);
		const entries = (await quiet.root.entries({}, 50, undefined, context)).items;
		assert.equal(entries.filter((entry) => entry.kind === RECALL_ENTRY).length, 0);
		await quiet.close();
		rmSync(root, { recursive: true, force: true });
	});
});
