import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { anchorIdentifiers, checkAnchors } from "../src/memory/anchors.ts";
import { saveClaim } from "../src/memory/save.ts";
import { openMemory } from "../src/memory/store.ts";

describe("a claim's identifiers", () => {
	it("are backticked spans, long quoted phrases, flags and code-cased names, without file names", () => {
		assert.deepEqual(
			anchorIdentifiers(
				'`openMemory` in `store.ts` drops tables when "the schema version differs"; pass --sweep to keep dreamSweep, ' +
					'SessionMeta and schema_version, but not "short".',
			),
			["openMemory", "the schema version differs", "--sweep", "dreamSweep", "SessionMeta", "schema_version"],
		);
	});

	it("are at most eight", () => {
		const names = Array.from({ length: 12 }, (_, index) => `nameNumber${index}`).join(" ");
		assert.equal(anchorIdentifiers(names).length, 8);
	});

	it("are none in plain prose", () => {
		assert.deepEqual(anchorIdentifiers("The cache lives outside the repository."), []);
	});
});

describe("checking code anchors", () => {
	it("flags a claim whose file changed a line naming it, and not one whose file changed elsewhere", async () => {
		const root = mkdtempSync(join(tmpdir(), "makora-anchors-"));
		const repo = join(root, "repo");
		mkdirSync(join(repo, "src"), { recursive: true });
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
				cwd: repo,
				encoding: "utf8",
			}).trim();
		git("init", "-q");
		writeFileSync(
			join(repo, "src", "cache.ts"),
			"export const cacheDir = '~/.cache/demo';\nexport const other = 1;\n",
		);
		writeFileSync(join(repo, "src", "title.ts"), "export function titleOf() {}\nexport const unrelated = 1;\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		const saved = git("rev-parse", "HEAD");

		const store = openMemory(":memory:");
		store.db.exec("INSERT INTO projects VALUES ('p', 'demo')");
		const save = (statement: string, file: string, commit: string) =>
			saveClaim(
				store,
				{
					statement,
					kind: "fact",
					subject: "Code",
					scope: "project",
					quote: undefined,
					files: [file],
					saidByUser: false,
					userAsked: false,
				},
				{ project: "p", session: undefined, commit, now: 1 },
			).id;
		const cache = save("`cacheDir` points at ~/.cache/demo.", "src/cache.ts", saved);
		save("`titleOf` names sessions.", "src/title.ts", saved);
		save("`cacheDir` was set before git.", "src/cache.ts", "");

		writeFileSync(
			join(repo, "src", "cache.ts"),
			"export const cacheDir = '~/.cache/other';\nexport const other = 1;\n",
		);
		writeFileSync(join(repo, "src", "title.ts"), "export function titleOf() {}\nexport const unrelated = 2;\n");
		git("commit", "-q", "-am", "change");
		const changed = git("rev-parse", "HEAD");

		// From a subfolder too: anchors are paths from the repository's top.
		const stale = await checkAnchors(store, "p", join(repo, "src"));
		assert.deepEqual(stale, [
			{ claim: cache, statement: "`cacheDir` points at ~/.cache/demo.", path: "src/cache.ts", changedBy: changed },
		]);
		const recorded = store.db.prepare("SELECT claim, changed_by AS changedBy FROM anchors ORDER BY claim").all();
		assert.deepEqual(
			recorded.map((row) => ({ ...row })),
			[
				{ claim: cache, changedBy: changed },
				{ claim: cache + 1, changedBy: null },
				{ claim: cache + 2, changedBy: null },
			],
		);
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
});
