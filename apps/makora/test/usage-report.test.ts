import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentId, EntryId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openApp } from "../src/app.ts";
import { parseCli } from "../src/cli-args.ts";
import { openSession } from "../src/session.ts";
import { createSession, sessionDatabase } from "../src/sessions.ts";
import { formatReport, type SessionReport, sessionReport } from "../src/usage-report.ts";
import { writeSettings } from "./fixtures/settings.ts";

const APP = fileURLToPath(new URL("..", import.meta.url));

type Where = { readonly home: string; readonly repo: string };

function workspace(): Where {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-usage-")));
	const home = join(root, "home");
	const repo = join(root, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "README.md"), "# demo\n");
	execFileSync("git", ["init", "-q"], { cwd: repo });
	// A subagent's worktree starts at HEAD, so the repository needs a commit.
	execFileSync("git", ["add", "README.md"], { cwd: repo });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
	writeSettings(home);
	return { home, repo };
}

async function run(args: readonly string[], where: Where) {
	const child = spawn(process.execPath, ["--import", join(APP, "src/source.ts"), join(APP, "src/main.ts"), ...args], {
		cwd: where.repo,
		env: { ...process.env, MAKORA_HOME: where.home, MAKORA_FAKE: "" },
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const [code] = await once(child, "exit");
	return { code: code as number | null, stdout, stderr };
}

const makora = (args: readonly string[], where: Where) => run(["--fake", ...args], where);

// `usage` takes no `--fake`: it never calls a model.
const usage = run;

const fence = (code: string) => `run this\n\`\`\`python\n${code}\n\`\`\``;

describe("makora usage", () => {
	it("reports a fake-model session's turns, cells, a failed cell, a subagent and its tokens", async () => {
		const where = workspace();
		const first = await makora(
			[
				"-p",
				fence('await write("a.txt", "hi\\n")\nprint(await read("a.txt"))\nprint((await bash("echo ok")).output)'),
			],
			where,
		);
		assert.equal(first.code, 0, first.stderr);
		const failed = await makora(["--continue", "-p", fence('raise ValueError("boom")')], where);
		assert.equal(failed.code, 0, failed.stderr);
		const spawned = await makora(
			[
				"--continue",
				"-p",
				fence(
					'await spawn("helper", "review", mode="review")\nprint((await collect(["helper"]))["helper"]["state"]["kind"])',
				),
			],
			where,
		);
		assert.equal(spawned.code, 0, spawned.stderr);

		const result = await usage(["usage", "--json"], where);
		assert.equal(result.code, 0, result.stderr);
		const report = JSON.parse(result.stdout) as SessionReport;
		assert.equal(report.schema, "makora.session-report/1");
		assert.equal(report.session.cwd, where.repo);
		assert.ok((report.session.fileBytes ?? 0) > 0);
		assert.equal(report.turns.userInputs, 3);
		assert.ok(report.turns.wallMs !== null && report.turns.wallMs >= 0);
		// Three root cells and the subagent's one.
		assert.equal(report.cells.count, 4);
		assert.equal(report.cells.failed, 1);
		assert.equal(report.cells.interrupted, 0);
		assert.equal(report.cells.calls.write, 1);
		assert.equal(report.cells.calls.read, 1);
		assert.equal(report.cells.calls.bash, 1);
		assert.equal(report.cells.calls.spawn, 1);
		assert.equal(report.subagents.count, 1);
		assert.equal(report.subagents.done, 1);
		assert.equal(report.subagents.maxDepth, 1);
		assert.deepEqual(
			report.usage.models.map((row) => row.name),
			["faux/faux-1"],
		);
		const total = report.usage.total;
		assert.ok(total !== null);
		assert.ok(total.output > 0 && total.cacheRead + total.cacheWrite > 0);
		assert.ok(total.costUsd !== null && total.costUsd > 0);
		assert.equal(total.costComplete, true);
		assert.equal(report.guards, null);
		assert.equal(report.jobs, null);

		const text = await usage(["usage", report.session.id], where);
		assert.equal(text.code, 0, text.stderr);
		assert.match(text.stdout, /^Cells {6}4: 1 failed, 0 interrupted$/m);
		assert.match(text.stdout, /^Subagents {2}1: 1 done, 0 stopped, 0 merged, 0 removed; max depth 1$/m);
		assert.match(text.stdout, /^Guards {5}not recorded$/m);
		assert.match(text.stdout, /^Jobs {7}not recorded$/m);
		assert.match(text.stdout, /faux\/faux-1 .*\$\d+\.\d{4}$/m);

		const last = await usage(["usage", "--last", "5", "--here"], where);
		assert.equal(last.code, 0, last.stderr);
		const lines = last.stdout.trim().split("\n");
		assert.equal(lines.length, 1);
		assert.match(lines[0]!, new RegExp(`^${report.session.id} .* 3 inputs {2}4 cells {2}[\\d,]+ tokens {2}\\$`));
		const elsewhere = await usage(["usage", "--last", "5", "--here"], { ...where, repo: where.home });
		assert.equal(elsewhere.stdout, "No sessions.\n");
		const missing = await usage(["usage", "no-such-session"], where);
		assert.equal(missing.code, 1);
		assert.match(missing.stderr, /no session no-such-session/);
	});

	it("reads a session that is open for writing in this process", async () => {
		const where = workspace();
		const app = openApp(where.home, true);
		const meta = createSession(app.paths.sessions, where.repo);
		const session = await openSession(app, meta, {}, BACKGROUND_CONTEXT);
		try {
			const report = await sessionReport(app.paths.sessions, meta);
			assert.equal(report.turns.userInputs, 0);
			assert.equal(report.cells.count, 0);
		} finally {
			await session.close();
		}
	});

	it("prints not recorded for what a session never kept", async () => {
		const where = workspace();
		const app = openApp(where.home, true);
		const meta = createSession(app.paths.sessions, where.repo);
		const report = await sessionReport(app.paths.sessions, meta);
		assert.equal(report.session.fileBytes, null);
		assert.equal(report.turns.wallMs, null);
		assert.equal(report.usage.total, null);
		const text = formatReport(report, (path) => path);
		assert.match(text, /^ {2}file {5}not recorded$/m);
		assert.match(text, /wall time not recorded$/m);
		assert.match(text, /^Tokens {5}not recorded$/m);
		assert.match(text, /^Subagents {2}none$/m);
	});

	it("prints unknown for a cost no provider reported, and counts guards and jobs when cells recorded them", async () => {
		const where = workspace();
		const app = openApp(where.home, true);
		const meta = createSession(app.paths.sessions, where.repo);
		await writeStoredSession(sessionDatabase(app.paths.sessions, meta.id));
		const report = await sessionReport(app.paths.sessions, meta);
		assert.deepEqual(
			report.usage.models.map((row) => [row.name, row.costUsd]),
			[
				["free/unpriced", null],
				["paid/model", 0.5],
			],
		);
		assert.equal(report.usage.total?.costUsd, 0.5);
		assert.equal(report.usage.total?.costComplete, false);
		assert.deepEqual(report.guards, { cells: 1, secretsMasked: 2, lokiRefused: 1, lokiNotes: 3 });
		assert.deepEqual(report.jobs, { cells: 2, ids: ["job-1", "job-2"] });
		assert.equal(report.cells.interrupted, 1);
		assert.equal(report.cells.failed, 1);
		const text = formatReport(report, (path) => path);
		assert.match(text, /free\/unpriced .* unknown$/m);
		assert.match(text, /total .* \$0\.5000 \+ unknown$/m);
		assert.match(text, /^Guards {5}2 secrets masked, 1 Loki refusals, 3 Loki notes \(1 cell\)$/m);
		assert.match(text, /^Jobs {7}2 started \(2 cells\)$/m);
	});
});

describe("usage arguments", () => {
	it("parses a session, --json, --last and --here, and refuses mixes", () => {
		assert.deepEqual(parseCli(["usage"], undefined), { kind: "usage", target: { kind: "session" }, json: false });
		assert.deepEqual(parseCli(["usage", "abc", "--json"], undefined), {
			kind: "usage",
			target: { kind: "session", id: "abc" },
			json: true,
		});
		assert.deepEqual(parseCli(["usage", "--last", "3", "--here"], undefined), {
			kind: "usage",
			target: { kind: "recent", count: 3, here: true },
			json: false,
		});
		for (const args of [
			["usage", "--last", "0"],
			["usage", "--here"],
			["usage", "abc", "--last", "2"],
			["usage", "-x"],
		]) {
			assert.equal(parseCli(args, undefined).kind, "error", args.join(" "));
		}
	});
});

const usageOf = (input: number, cost: number) => ({
	input,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

const cellResult = (id: string, details: object, text = "ok", isError = false) => ({
	role: "toolResult" as const,
	toolCallId: id,
	toolName: "python",
	content: [{ type: "text" as const, text }],
	isError,
	details,
	timestamp: 1_000,
});

/** A session database as Durable lays it out, with python details a newer kernel writes and an unpriced model. */
async function writeStoredSession(file: string): Promise<void> {
	const storage = await openNodeSqliteStorage(file);
	try {
		const conversationId = await storage.mintId<ConversationId>();
		const kernel = { cell: 1, python: "3.12", dill: "0.3", cwd: "/" };
		const entry = async (message: object) => ({
			type: "entry" as const,
			value: {
				id: await storage.mintId<EntryId>(),
				conversationId,
				kind: "pi.tool-result",
				model: [message],
			},
		});
		const writes = [
			{ type: "conversation" as const, value: { id: conversationId } },
			await entry(
				cellResult("a", { kernel, guards: { secretsMasked: 2, lokiRefused: 1, lokiNotes: 3 }, jobs: ["job-1"] }),
			),
			await entry(cellResult("b", { kernel: { ...kernel, cell: 2 }, jobs: ["job-1", "job-2"] })),
			await entry(
				cellResult("c", { kernel: { ...kernel, cell: 3 }, interrupted: true }, "cell 3 timed out after 5s"),
			),
			// A failed cell whose own output has a line like the one an interrupted cell's result ends with.
			await entry(cellResult("d", { kernel: { ...kernel, cell: 4 } }, "cell 4 interrupted\nValueError: boom", true)),
			{
				type: "document.create" as const,
				record: {
					id: await storage.mintId<DocumentId>(),
					kind: "pi.usage",
					scope: { kind: "conversation" as const, conversationId },
					history: "latest" as const,
					fork: "initial" as const,
				},
				content: {
					version: 1,
					kind: "base" as const,
					value: { models: { "paid/model": usageOf(100, 0.5), "free/unpriced": usageOf(200, 0) }, tools: {} },
				},
			},
		];
		// The fixture's messages are plain JSON that Durable stores as given.
		const result = await storage.commit([writes as never], () => {}, BACKGROUND_CONTEXT);
		assert.equal(result.stored, 1);
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
	}
}
