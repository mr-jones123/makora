// Pointers: when a cell writes or edits a file a claim of memory is about, the cell's result names the claim, so the
// model checks that it still holds after the change. Each claim once per conversation; on with `memory.recall`.
import { existsSync } from "node:fs";
import { relative } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { git } from "../repl/git-tree.ts";
import { projectOf } from "./project.ts";
import { type ClaimRow, memoryPath, openMemory, selectClaims } from "./store.ts";

/** The lines a cell's result gets for the files it wrote, in the folder `cwd` of conversation `conversation`. */
export type Pointers = (cwd: string, files: readonly string[], conversation: ConversationId) => Promise<string[]>;

/** The pointers of one session: claims anchored to the files a cell wrote, each named once per conversation. */
export function sessionPointers(home: string, enabled: () => boolean): Pointers {
	const shown = new Map<ConversationId, Set<number>>();
	return async (cwd, files, conversation) => {
		if (!enabled() || files.length === 0 || !existsSync(memoryPath(home))) return [];
		const seen = shown.get(conversation) ?? new Set<number>();
		shown.set(conversation, seen);
		const fresh: { readonly claim: ClaimRow; readonly path: string }[] = [];
		for (const each of await anchoredClaims(home, cwd, files)) {
			if (seen.has(each.claim.id)) continue;
			seen.add(each.claim.id);
			fresh.push(each);
		}
		return fresh.map(
			({ claim, path }) =>
				`[memory] #${claim.id} (${claim.kind}) is about ${path}: ${claim.statement} Check it still holds after this change.`,
		);
	};
}

/** The live claims of `cwd`'s project anchored to `files` (absolute paths), with the path each is about. */
async function anchoredClaims(
	home: string,
	cwd: string,
	files: readonly string[],
): Promise<{ readonly claim: ClaimRow; readonly path: string }[]> {
	// Anchors are paths from the repository's top: outside a repository nothing is anchored.
	const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
	if (top === undefined) return [];
	const paths = [...new Set(files.map((file) => relative(top, file)))].filter((path) => !path.startsWith(".."));
	if (paths.length === 0) return [];
	const project = await projectOf(cwd);
	const store = openMemory(memoryPath(home));
	try {
		const rows = store.db
			.prepare(
				`SELECT DISTINCT a.claim, a.path FROM anchors a JOIN claims c ON c.id = a.claim
				WHERE a.path IN (${paths.map(() => "?").join(",")}) AND c.status IN ('confirmed', 'proposed')
				AND (c.project IS NULL OR c.project = ?) ORDER BY a.claim`,
			)
			.all(...paths, project.id) as { claim: number; path: string }[];
		return rows.flatMap((row) =>
			selectClaims(store.db, "c.id = ?", row.claim).map((claim) => ({ claim, path: row.path })),
		);
	} finally {
		store.close();
	}
}
