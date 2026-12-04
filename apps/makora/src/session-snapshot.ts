// Reading a session offline: a consistent copy of its `session.sqlite` opened with Durable's storage, so a session
// open in another makora is read as it stands and never written.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor, Page, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

/** Run `read` over Durable's storage of a snapshot of the database at `file`; the snapshot is removed after. */
export async function readSessionSnapshot<T>(file: string, read: (storage: Storage) => Promise<T>): Promise<T> {
	// Durable's storage migrates on open, which a read-only open refuses, and the session may be open in another
	// makora: VACUUM INTO copies a consistent snapshot from a live WAL database, and the copy is opened instead.
	const dir = mkdtempSync(join(tmpdir(), "makora-session-"));
	const copy = join(dir, "session.sqlite");
	try {
		const source = new DatabaseSync(file, { readOnly: true });
		try {
			source.prepare("VACUUM INTO ?").run(copy);
		} finally {
			source.close();
		}
		const storage = await openNodeSqliteStorage(copy);
		try {
			return await read(storage);
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Every item of a paged scan, following its cursors. */
export async function scanAll<T>(page: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): Promise<T[]> {
	const items: T[] = [];
	let cursor: Cursor | undefined;
	do {
		const next = await page(cursor);
		items.push(...next.items);
		cursor = next.next;
	} while (cursor !== undefined);
	return items;
}
