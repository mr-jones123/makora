// The file-backed models store: round-trips refreshed provider catalogs and never exposes a partial file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ModelsStoreEntry } from "@earendil-works/pi-ai";
import { FileModelsStore } from "../src/models-store.ts";

function entry(id: number): ModelsStoreEntry {
	return { models: [], lastModified: id };
}

function tmp(): string {
	return mkdtempSync(join(tmpdir(), "makora-models-store-"));
}

/** Run `body` with a fresh temp directory, removed afterwards. */
async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
	const dir = tmp();
	try {
		await body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("the file-backed models store", () => {
	it("reads undefined from a missing file", async () => {
		await withDir(async (dir) => {
			const store = new FileModelsStore(join(dir, "models.json"));
			assert.equal(await store.read("deepseek"), undefined);
		});
	});

	it("round-trips write, read and delete", async () => {
		await withDir(async (dir) => {
			const store = new FileModelsStore(join(dir, "models.json"));
			await store.write("deepseek", entry(1));
			assert.deepEqual(await store.read("deepseek"), entry(1));
			await store.delete("deepseek");
			assert.equal(await store.read("deepseek"), undefined);
		});
	});

	it("two stores on one path see each other's writes", async () => {
		await withDir(async (dir) => {
			const path = join(dir, "models.json");
			await new FileModelsStore(path).write("a", entry(1));
			assert.deepEqual(await new FileModelsStore(path).read("a"), entry(1));
		});
	});

	it("creates a missing home folder and writes the file private to the user", async () => {
		await withDir(async (dir) => {
			const path = join(dir, "fresh-home", "models.json");
			await new FileModelsStore(path).write("a", entry(1));
			assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: entry(1) });
			assert.equal(statSync(path).mode & 0o777, 0o600);
		});
	});

	it("writes the whole file as one JSON object", async () => {
		await withDir(async (dir) => {
			const path = join(dir, "models.json");
			await new FileModelsStore(path).write("a", entry(1));
			assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: entry(1) });
		});
	});
});
