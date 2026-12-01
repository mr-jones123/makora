// Code anchors: the files a claim is about, at the commit HEAD was at when it was saved. A dream asks git whether a
// later commit changed a line naming what the claim names; such a claim is flagged stale in the report and the wiki,
// never retired, since a pilot found about one alarm in eight false.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MemoryStore } from "./store.ts";

/** A claim whose anchored file changed where it names one of the claim's identifiers. */
export interface StaleAnchor {
	readonly claim: number;
	readonly statement: string;
	readonly path: string;
	/** The newest commit since the anchor that touched such a line. */
	readonly changedBy: string;
}

const run = promisify(execFile);

/**
 * Check the anchors of the project's live claims against the repository at `cwd`, record on each anchor the commit
 * that changed it (or none), and return the stale ones. Anchors made outside git, and repositories or commits git no
 * longer has, are skipped.
 */
export async function checkAnchors(store: MemoryStore, project: string, cwd: string): Promise<StaleAnchor[]> {
	const anchors = store.db
		.prepare(
			`SELECT a.claim, a.path, a."commit", c.statement FROM anchors a JOIN claims c ON c.id = a.claim
			WHERE a."commit" != '' AND c.project = ? AND c.status NOT IN ('superseded', 'merged') ORDER BY a.claim, a.path`,
		)
		.all(project) as { claim: number; path: string; commit: string; statement: string }[];
	const record = store.db.prepare("UPDATE anchors SET changed_by = ? WHERE claim = ? AND path = ?");
	const stale: StaleAnchor[] = [];
	for (const anchor of anchors) {
		const names = anchorIdentifiers(anchor.statement);
		if (names.length === 0) continue;
		const changedBy = await changingCommit(cwd, anchor.commit, anchor.path, names);
		if (changedBy === "unknown") continue;
		record.run(changedBy ?? null, anchor.claim, anchor.path);
		if (changedBy !== undefined)
			stale.push({ claim: anchor.claim, statement: anchor.statement, path: anchor.path, changedBy });
	}
	return stale;
}

// The newest commit after `commit` whose diff of `path` adds or removes a line matching one of `names`; "unknown" when
// git cannot answer (no repository, a commit it lost).
async function changingCommit(
	cwd: string,
	commit: string,
	path: string,
	names: readonly string[],
): Promise<string | undefined | "unknown"> {
	// -G reads an extended regular expression, so the names join as one alternation; :(top) makes the path the
	// repository-relative one the anchor holds, whatever folder of it `cwd` is.
	const pattern = names.map(escapeRegex).join("|");
	try {
		const { stdout } = await run(
			"git",
			["-C", cwd, "log", "--format=%H", `-G${pattern}`, `${commit}..HEAD`, "--", `:(top)${path}`],
			{ encoding: "utf8" },
		);
		return stdout.split("\n")[0]?.trim() || undefined;
	} catch {
		return "unknown";
	}
}

// At most this many identifiers per claim: more makes the pattern match nearly any change.
const MAX_IDENTIFIERS = 8;

// What names code in a claim, in the order they are looked for: backticked spans, quoted phrases of 8 or more
// characters, --flags, then camelCase, PascalCase and snake_case names.
const IDENTIFIER_PATTERNS: readonly RegExp[] = [
	/`([^`\n]+)`/g,
	/"([^"\n]{8,})"/g,
	/(--[A-Za-z][\w-]*)/g,
	/\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)\b/g,
	/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g,
	/\b([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b/g,
];

// A file name says where, not what: the anchor's path already covers it.
const FILE_NAME =
	/[\\/]|\.(?:[cm]?[jt]sx?|py|md|json|ya?ml|toml|sh|rs|go|c|h|cc|cpp|hpp|java|kt|rb|css|scss|html|txt|lock|sql|sqlite)$/i;

/** The identifiers a dream looks for in an anchored file's history: at most 8, file names left out. */
export function anchorIdentifiers(statement: string): string[] {
	const found: string[] = [];
	for (const pattern of IDENTIFIER_PATTERNS) {
		for (const match of statement.matchAll(pattern)) {
			const name = match[1]!.trim();
			if (name === "" || FILE_NAME.test(name) || found.includes(name)) continue;
			found.push(name);
			if (found.length === MAX_IDENTIFIERS) return found;
		}
	}
	return found;
}

function escapeRegex(text: string): string {
	return text.replace(/[.[\]()*+?{}|^$\\]/g, "\\$&");
}
