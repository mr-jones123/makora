// Rules from AGENTS.md that apply to apps/makora, checked over the files: no inline imports, a purpose comment opening
// every source file, and a line cap per source file. Files over the cap when this test was written keep their size
// then as their own cap: they may shrink, never grow. `any` is left to biome (noExplicitAny is in its recommended set,
// which apps/makora/biome.json turns on).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(APP, "src");
const TEST = join(APP, "test");

const MAX_LINES = 700;
const GRANDFATHERED: Readonly<Record<string, number>> = {
	"src/tui/run.ts": 1002,
};

function typescriptFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

function rel(path: string): string {
	return relative(APP, path);
}

// Built from parts so this file does not match itself.
const INLINE_IMPORT = new RegExp(["await\\s+imp", "ort\\s*\\(|(?<![\\w.$])imp", "ort\\s*\\(\\s*[\"'`]"].join(""));

describe("apps/makora structure", () => {
	it("has no inline or dynamic imports", () => {
		const offenders = [...typescriptFiles(SRC), ...typescriptFiles(TEST)].flatMap((file) =>
			readFileSync(file, "utf8")
				.split("\n")
				.flatMap((line, index) => (INLINE_IMPORT.test(line) ? [`${rel(file)}:${index + 1}`] : [])),
		);
		assert.deepEqual(offenders, [], `use top-level imports only (AGENTS.md):\n${offenders.join("\n")}`);
	});

	it("opens every source file with a comment saying what it is for", () => {
		const missing = typescriptFiles(SRC).filter((file) => !readFileSync(file, "utf8").startsWith("//"));
		assert.deepEqual(missing.map(rel), [], "start each file with a `//` line saying what the file is for");
	});

	it("keeps source files under the line cap", () => {
		const over = typescriptFiles(SRC).flatMap((file) => {
			const lines = readFileSync(file, "utf8").split("\n").length - 1;
			const cap = GRANDFATHERED[rel(file)] ?? MAX_LINES;
			return lines > cap ? [`${rel(file)}: ${lines} lines (cap ${cap}); split it by concept`] : [];
		});
		assert.deepEqual(over, [], over.join("\n"));
	});

	it("lists only grandfathered files that still exist and are still over the cap", () => {
		const stale = Object.keys(GRANDFATHERED).filter((path) => {
			const lines = readFileSync(join(APP, path), "utf8").split("\n").length - 1;
			return lines <= MAX_LINES;
		});
		assert.deepEqual(stale, [], "these files are under the cap now: remove them from GRANDFATHERED");
	});
});
