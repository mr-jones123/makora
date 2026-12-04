import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PINNED_SOURCES_PATH, readPinnedSources, writePinnedSources } from "../catalog/sources/pinned.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const NO_FETCH = 'data:text/javascript,globalThis.fetch = () => { throw new Error("network fetch"); };';

describe("pinned catalog sources", () => {
	it("keeps every source, NVIDIA's id map included, through a write and a read", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-sources-"));
		try {
			const sources = readPinnedSources();
			const path = join(dir, "sources.json.gz");
			writePinnedSources(sources, path);
			expect(readPinnedSources(path)).toEqual(sources);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("pins a snapshot holding every upstream source", () => {
		const sources = readPinnedSources(PINNED_SOURCES_PATH);
		expect(Object.keys(sources.modelsDev).length).toBeGreaterThan(0);
		expect(Object.keys(sources.modelsDevDecisions).length).toBeGreaterThan(0);
		expect(sources.nvidiaModelIds.size).toBeGreaterThan(0);
		expect(sources.radius.length).toBeGreaterThan(0);
	});

	it("builds the catalog without fetching anything", () => {
		const dir = mkdtempSync(join(tmpdir(), "pinned-catalog-"));
		try {
			const run = spawnSync(
				process.execPath,
				["--import", NO_FETCH, "catalog/generate.ts", "--strict", "--json-only", "--json-output", dir],
				{ cwd: packageRoot, encoding: "utf8" },
			);
			expect(run.status, run.stderr).toBe(0);
			expect(readdirSync(dir).length).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
