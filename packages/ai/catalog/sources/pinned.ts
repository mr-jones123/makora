// The pinned upstream sources: the catalog builds from this snapshot, not from the live APIs, so every build of a
// commit gives the same models and an upstream change cannot fail an unrelated test run.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CatalogSources } from "./index.ts";

/** The committed snapshot the catalog builds from; `generate-models -- --refresh-sources` replaces it. */
export const PINNED_SOURCES_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "sources.json.gz");

type PinnedSources = Omit<CatalogSources, "nvidiaModelIds"> & { nvidiaModelIds: [string, string][] };

/** The sources pinned at `path`. */
export function readPinnedSources(path = PINNED_SOURCES_PATH): CatalogSources {
	// Our own file, written by writePinnedSources from fetched sources.
	const pinned = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as PinnedSources;
	return { ...pinned, nvidiaModelIds: new Map(pinned.nvidiaModelIds) };
}

/** Pins `sources` at `path`. */
export function writePinnedSources(sources: CatalogSources, path = PINNED_SOURCES_PATH): void {
	const pinned: PinnedSources = { ...sources, nvidiaModelIds: [...sources.nvidiaModelIds] };
	writeFileSync(path, gzipSync(JSON.stringify(pinned), { level: 9 }));
}
