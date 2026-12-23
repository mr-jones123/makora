// A file-backed store for refreshed provider catalogs: one JSON object under the makora home, written atomically so
// a reader never sees a partial file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from "@earendil-works/pi-ai";

/** One provider id's refreshed catalog. */
type StoredModels = Record<string, ModelsStoreEntry>;

/** Lock-free JSON store; writes rename over the path, so the only states a reader sees are the old or the new file. */
export class FileModelsStore implements ModelsStore {
	readonly #path: string;

	constructor(path: string) {
		this.#path = path;
	}

	#readAll(): StoredModels {
		try {
			return JSON.parse(readFileSync(this.#path, "utf8")) as StoredModels;
		} catch {
			// A store that does not exist yet is empty; a corrupt one is rebuilt by the next write.
			return {};
		}
	}

	#writeAll(data: StoredModels): void {
		const dir = dirname(this.#path);
		// A fresh home has no folder yet, and the store is private to the user.
		mkdirSync(dir, { recursive: true });
		const tmp = join(dir, `.${basename(this.#path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
		writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
		renameSync(tmp, this.#path);
	}

	async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
		options?.signal?.throwIfAborted();
		return this.#readAll()[providerId];
	}

	async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		const data = this.#readAll();
		data[providerId] = entry;
		this.#writeAll(data);
	}

	async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		const data = this.#readAll();
		delete data[providerId];
		this.#writeAll(data);
	}
}
