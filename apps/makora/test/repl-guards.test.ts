import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { pythonDetails } from "../src/repl/details.ts";
import { LokiSession } from "../src/repl/loki.ts";
import patterns from "../src/repl/secret-patterns.json" with { type: "json" };
import { SecretMasker } from "../src/repl/secrets.ts";
import { openSession } from "../src/session.ts";
import { latestSession } from "../src/sessions.ts";

const APP = fileURLToPath(new URL("..", import.meta.url));

type Where = { readonly root: string; readonly home: string; readonly repo: string; readonly stub: string };

/** How the stub answers one Loki subcommand. */
type Answer = { readonly code: number; readonly stderr: string };

/** A temp makora home, a git repository (with a Loki policy unless `policy` is false) and a stub `loki`. */
function workspace(answers: Readonly<Record<string, Answer>> = {}, policy = true): Where {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-guards-")));
	const home = join(root, "home");
	const repo = join(root, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "app.py"), "x = 1\n");
	if (policy) {
		mkdirSync(join(repo, ".loki"));
		writeFileSync(join(repo, ".loki", "loki.json"), "{}\n");
	}
	execFileSync("git", ["init", "-q"], { cwd: repo });
	writeFileSync(join(root, "answers.json"), JSON.stringify(answers));
	const stub = join(root, "loki");
	writeFileSync(
		stub,
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(join(root, "calls.jsonl"))}, JSON.stringify({ args, cwd: process.cwd(), stdin }) + "\\n");
const answer = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, "answers.json"))}, "utf8"))[args[2]];
if (answer) process.stderr.write(answer.stderr);
process.exit(answer ? answer.code : 0);
`,
	);
	chmodSync(stub, 0o755);
	return { root, home, repo, stub };
}

/** The calls the stub `loki` saw, oldest first. */
function lokiCalls(where: Where): { args: string[]; cwd: string; stdin: string }[] {
	const log = join(where.root, "calls.jsonl");
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

/** Run `makora --fake -p <prompt>` in the repository with `LOKI_BIN` set to `loki`. */
async function makora(prompt: string, where: Where, loki = where.stub) {
	const child = spawn(
		process.execPath,
		["--import", join(APP, "src/source.ts"), join(APP, "src/main.ts"), "--fake", "-p", prompt],
		{ cwd: where.repo, env: { ...process.env, MAKORA_HOME: where.home, MAKORA_FAKE: "", LOKI_BIN: loki } },
	);
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const [code] = await once(child, "exit");
	assert.equal(code, 0, stderr);
}

const cell = (code: string) => `\`\`\`python\n${code}\n\`\`\``;

/** The root conversation's python results of the latest session, oldest first, with their text. */
async function pythonResults(where: Where) {
	const app = openApp(where.home, true);
	const meta = latestSession(app.paths.sessions, where.repo);
	assert.ok(meta !== undefined);
	const session = await openSession(app, meta, {}, BACKGROUND_CONTEXT);
	try {
		const page = await session.root.entries({ order: "ascending" }, 1_000, undefined, BACKGROUND_CONTEXT);
		return page.items.flatMap((entry: EntryRecord) => {
			const message = entry.model?.[0];
			if (message?.role !== "toolResult" || message.toolName !== "python") return [];
			const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			return [{ text, details: pythonDetails(message.details) }];
		});
	} finally {
		await session.close();
	}
}

describe("Loki checks", () => {
	it("blocks a write Loki refuses, leaving the file unchanged and raising in the cell", async () => {
		const where = workspace({ protect: { code: 1, stderr: "loki: app.py is protected" } });
		await makora(
			cell('try:\n    await write("app.py", "x = 2\\n")\nexcept HostError as error:\n    print("refused:", error)'),
			where,
		);
		assert.equal(readFileSync(join(where.repo, "app.py"), "utf8"), "x = 1\n");
		const [result] = await pythonResults(where);
		assert.match(result!.text, /refused: loki: app\.py is protected/);
		assert.deepEqual(result!.details?.guards, { lokiRefused: 1 });
		assert.deepEqual(
			result!.details?.calls?.map((each) => each.isError),
			[true],
		);
		const [call] = lokiCalls(where);
		const path = join(where.repo, "app.py");
		assert.deepEqual(call!.args, ["--root", where.repo, "protect", "--file", path, "--preview", "ultron"]);
		assert.equal(call!.cwd, where.repo);
		assert.deepEqual(JSON.parse(call!.stdin), {
			cwd: where.repo,
			tool_name: "write",
			tool_input: { path, content: "x = 2\n" },
		});
	});

	it("runs a write Loki notes, appends the note, and previews an edit as the file's new content", async () => {
		const where = workspace({ protect: { code: 0, stderr: "loki: consider a test" } });
		await makora(cell('await write("new.py", "y = 1\\n")\nawait edit("app.py", "x = 1", "x = 3")'), where);
		assert.equal(readFileSync(join(where.repo, "new.py"), "utf8"), "y = 1\n");
		assert.equal(readFileSync(join(where.repo, "app.py"), "utf8"), "x = 3\n");
		const [result] = await pythonResults(where);
		assert.match(result!.text, /loki: consider a test\nloki: consider a test$/);
		assert.deepEqual(result!.details?.guards, { lokiNotes: 2 });
		const edit = lokiCalls(where).find((call) => call.args.includes(join(where.repo, "app.py")));
		assert.equal(JSON.parse(edit!.stdin).tool_input.content, "x = 3\n");
		// Files written through write() and edit() were checked before; the hook after the cell leaves them out.
		assert.equal(
			lokiCalls(where).some((call) => call.args[2] === "hook"),
			false,
		);
	});

	it("does not run a shell command whose writes Loki refuses", async () => {
		const where = workspace({ "shell-writes": { code: 2, stderr: "writes app.py; use write()" } });
		await makora(
			cell('try:\n    await bash("echo hi > out.txt")\nexcept HostError as error:\n    print(error)'),
			where,
		);
		assert.equal(existsSync(join(where.repo, "out.txt")), false);
		const [result] = await pythonResults(where);
		assert.match(result!.text, /bash command was not run: writes app\.py; use write\(\)/);
		const [call] = lokiCalls(where);
		assert.deepEqual(call!.args, ["--root", where.repo, "shell-writes", "--harness", "pi"]);
		assert.deepEqual(JSON.parse(call!.stdin), {
			cwd: where.repo,
			tool_name: "bash",
			tool_input: { command: "echo hi > out.txt" },
		});
	});

	it("runs Loki's hook over the files a cell changed by other means", async () => {
		const where = workspace({ hook: { code: 0, stderr: "loki: made.py looks fine" } });
		await makora(
			cell(
				'open("made.py", "w").write("y = 1\\n")\nopen("app.py", "a").write("z = 2\\n")\nawait write("w.py", "w\\n")',
			),
			where,
		);
		const hook = lokiCalls(where).find((call) => call.args[2] === "hook");
		assert.deepEqual(
			[...hook!.args.slice(3)].sort(),
			["--file", "--file", join(where.repo, "app.py"), join(where.repo, "made.py")].sort(),
		);
		const [result] = await pythonResults(where);
		assert.match(result!.text, /loki: made\.py looks fine$/);

		writeFileSync(
			join(where.root, "answers.json"),
			JSON.stringify({ hook: { code: 1, stderr: "loki: lint failed" } }),
		);
		await makora(cell('open("made.py", "a").write("y = 2\\n")'), where);
		const results = await pythonResults(where);
		assert.match(results.at(-1)!.text, /loki gate failed:\nloki: lint failed$/);
	});

	it("checks a file written through write() again when the cell changed it by other means, and notes a silent failure", async () => {
		const where = workspace({ hook: { code: 3, stderr: "" } });
		await makora(cell('await write("w.py", "w = 1\\n")\nopen("w.py", "a").write("w = 2\\n")'), where);
		const hook = lokiCalls(where).find((call) => call.args[2] === "hook");
		assert.deepEqual(hook!.args.slice(3), ["--file", join(where.repo, "w.py")]);
		const [result] = await pythonResults(where);
		assert.match(result!.text, /loki gate failed:\nloki exited with 3$/);
	});

	it("says once per session that a policy has no binary, and writes unchecked", async () => {
		const where = workspace();
		await makora("python", where, join(where.root, "no-such-loki"));
		const results = await pythonResults(where);
		const notice = "Loki policy found but no loki binary; writes are not checked";
		assert.deepEqual(
			results.map((result) => result.text.includes(notice)),
			[true, false],
		);
		assert.deepEqual(results[0]!.details?.guards, { lokiNotes: 1 });
	});

	it("sends Loki the real path of a working directory reached through a symlink", async () => {
		// A subagent's checkout under /var/folders on macOS is reached through the /var symlink, while git reports the
		// root by its real path; Loki refused every bash() there: "shell cwd must be a non-symlinked directory inside the root".
		const where = workspace();
		const link = join(where.root, "link");
		symlinkSync(where.repo, link);
		const previous = process.env.LOKI_BIN;
		process.env.LOKI_BIN = where.stub;
		try {
			const loki = await new LokiSession().open(link);
			assert.deepEqual(await loki.check("bash", { command: "echo hi" }), { kind: "run" });
		} finally {
			if (previous === undefined) delete process.env.LOKI_BIN;
			else process.env.LOKI_BIN = previous;
		}
		const [call] = lokiCalls(where);
		assert.deepEqual(call!.args, ["--root", where.repo, "shell-writes", "--harness", "pi"]);
		assert.equal(JSON.parse(call!.stdin).cwd, where.repo);
	});

	it("never calls Loki in a repository without a policy", async () => {
		const where = workspace({ protect: { code: 1, stderr: "refused" } }, false);
		await makora(cell('await write("app.py", "x = 2\\n")\nawait bash("echo hi > out.txt")'), where);
		assert.equal(readFileSync(join(where.repo, "app.py"), "utf8"), "x = 2\n");
		assert.deepEqual(lokiCalls(where), []);
	});
});

// Split so this file never holds a whole key.
const KEY = ["sk-ant-", "api03-", "FAKE0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R"].join("");

describe("secret masking", () => {
	it("masks every flagged example of the rules and leaves every passing one alone", () => {
		for (const rule of patterns.rules.filter((each) => each.scopes === undefined)) {
			for (const parts of rule.examples.flag) {
				assert.match(new SecretMasker().mask(parts.join("")), /\[REDACTED:/, rule.id);
			}
			for (const parts of rule.examples.pass) {
				assert.equal(new SecretMasker().mask(parts.join("")), parts.join(""), rule.id);
			}
		}
	});

	it("holds a private key's body when a second key begins before the first one's end line", () => {
		// Found by STITCH++: the stream held text from the last open key, so the first key's header went out alone and
		// its body, not recognisable without the header, went out unmasked at the flush.
		const header = ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].join("");
		const body = "FAKE0a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V";
		const text = `${header}\n${body}${header}\n`;
		const masker = new SecretMasker();
		const shown = masker.stream(text) + masker.flush();
		assert.equal(shown.includes(body), false);
		assert.equal(shown, new SecretMasker().mask(text));
	});

	it("holds a private key until its own end line, not until any text that starts like one", () => {
		// Found by STITCH++: a "-----END" fragment of other text released the key's header and a short body unmasked.
		const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
		const end = ["-----END ", "PRIVATE KEY-----"].join("");
		const body = "c2hvcnQgYm9keSBsaW5lIDE";
		const first = `${begin}\n${body}\nnote: -----ENDING soon\n`;
		const masker = new SecretMasker();
		const shown = masker.stream(first) + masker.stream(`${end}\n`) + masker.flush();
		assert.equal(shown.includes(body), false);
		assert.equal(shown, new SecretMasker().mask(`${first}${end}\n`));
	});

	it("holds every private key from the first one's line while any key is still open", () => {
		// Found by STITCH++: a closed key whose end line came after an open key's BEGIN was cut at that BEGIN.
		const begin = (label: string) => ["-----BEGIN ", `${label}PRIVATE KEY-----`].join("");
		const end = (label: string) => ["-----END ", `${label}PRIVATE KEY-----`].join("");
		const body = "c2hvcnQgYm9keSBsaW5lIDE";
		const text = `${begin("RSA ")}\n${body}\n${begin("")}\nc2Vjb25kIGJvZHkgbGluZQ\n${end("RSA ")}\n`;
		const masker = new SecretMasker();
		const shown = masker.stream(text) + masker.flush();
		assert.equal(shown.includes(body), false);
		assert.equal(shown, new SecretMasker().mask(text));
	});

	it("masks a secret split across stream chunks, and a private key across lines", () => {
		const masker = new SecretMasker();
		const shown = [masker.stream(`key=${KEY.slice(0, 12)}`), masker.stream(`${KEY.slice(12)}\nnext`), masker.flush()];
		assert.deepEqual(shown, ["", "key=[REDACTED:anthropic_key]\n", "next"]);
		const [flagged] = patterns.rules.find((rule) => rule.id === "private_key")!.examples.flag;
		const lines = flagged!.join("").split(/(?<=\n)/);
		const streamed = lines.map((line) => masker.stream(line)).join("") + masker.flush();
		assert.equal(streamed, "[REDACTED:private_key]");
		assert.equal(masker.masked, 2);
	});

	it("masks a cell's stream, result and recorded call arguments, and leaves its variables alone", async () => {
		const where = workspace({}, false);
		const code = [
			"import asyncio, sys",
			`key = ${JSON.stringify(KEY.slice(0, 10))} + ${JSON.stringify(KEY.slice(10))}`,
			'sys.stdout.write("token=" + key[:12])',
			"await asyncio.sleep(0.2)",
			'sys.stdout.write(key[12:] + "\\n")',
			'await write("k.txt", key)',
			"print(len(key))",
			"key",
		].join("\n");
		await makora(cell(code), where);
		assert.equal(readFileSync(join(where.repo, "k.txt"), "utf8"), KEY);
		const [result] = await pythonResults(where);
		assert.equal(result!.text.includes(KEY.slice(7)), false, result!.text);
		assert.match(result!.text, /token=\[REDACTED:anthropic_key\]\n/);
		assert.match(result!.text, new RegExp(`\\n${KEY.length}\\n`));
		assert.match(result!.text, /Out: '\[REDACTED:anthropic_key\]'/);
		assert.deepEqual(result!.details?.calls?.[0]?.args, { path: "k.txt", content: "[REDACTED:anthropic_key]" });
		assert.deepEqual(result!.details?.guards, { secretsMasked: 3 });
	});
});
