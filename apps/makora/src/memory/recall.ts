// Recall: before each message the user sends, the claims of earlier sessions that bear on it, placed as a
// `makora.recall` entry just before the message, so the model sees them without searching and the transcript keeps
// what it saw. A claim counts only when it is close: near in meaning, or sharing words that carry meaning.

import { claimLine } from "./brief.ts";
import type { EmbedConfig } from "./embed.ts";
import { embed, vectorBytes } from "./embed.ts";
import type { Project } from "./project.ts";
import { type ClaimRow, type MemoryStore, selectClaims, vectorModel } from "./store.ts";
import { isUnused, recentReads } from "./use.ts";

/** The entry kind of a recall in a transcript. */
export const RECALL_ENTRY = "makora.recall";

/** What a recall entry keeps: the claims it showed, and its text. */
export type RecallData = { readonly claims: number[]; readonly text: string };

/** What a recall leaves out and how it embeds the message. */
export type RecallOptions = {
	/** Claims the session's brief already shows. */
	readonly exclude: ReadonlySet<number>;
	readonly embed: EmbedConfig;
	readonly now: number;
};

// A few claims say what bears on a message; more would bury it.
const MAX_CLAIMS = 3;
// Below this, a claim's meaning is not close to the message's; consolidation calls pairs this far apart distinct.
const MIN_SIMILARITY = 0.5;
// One shared word is chance; two words that carry meaning are a topic.
const MIN_SHARED_WORDS = 2;

/**
 * The live claims of `project` and the user's that bear on `message`, closest first, at most 3, without those in
 * `options.exclude` and unused ones (`isUnused`). Logged as read, as a search's results are.
 */
export async function recallClaims(
	store: MemoryStore,
	project: Project,
	message: string,
	options: RecallOptions,
): Promise<ClaimRow[]> {
	const near = await nearClaims(store, project, message, options.embed);
	const worded = wordedClaims(store, project, message);
	const reads = recentReads(store, options.now);
	const chosen: ClaimRow[] = [];
	for (const claim of [...near, ...worded]) {
		if (options.exclude.has(claim.id) || chosen.some((each) => each.id === claim.id)) continue;
		if (isUnused(claim, reads, options.now)) continue;
		chosen.push(claim);
		if (chosen.length === MAX_CLAIMS) break;
	}
	const read = store.db.prepare("INSERT INTO reads (claim, at) VALUES (?, ?)");
	for (const claim of chosen) read.run(claim.id, options.now);
	return chosen;
}

/** The text a recall entry shows the model. */
export function recallText(claims: readonly ClaimRow[]): string {
	return [
		"[memory] Claims from earlier sessions that may bear on this message. A claim can be out of date: check it before you rely on it.",
		...claims.map(claimLine),
	].join("\n");
}

const LIVE = "c.status IN ('confirmed', 'proposed') AND (c.project IS NULL OR c.project = ?)";

// Claims without a vector of the current model, or a message Ollama cannot embed, leave this to the words.
async function nearClaims(
	store: MemoryStore,
	project: Project,
	message: string,
	config: EmbedConfig,
): Promise<ClaimRow[]> {
	if (!store.vec || vectorModel(store)?.startsWith(`${config.model}:`) !== true) return [];
	const result = await embed([message], config, store);
	if (result.kind === "unavailable") return [];
	const rows = store.db
		.prepare(
			`SELECT c.id, 1 - vec_distance_cosine(v.embedding, ?) AS similarity
			FROM claims c JOIN claims_vec v ON v.claim = c.id WHERE ${LIVE} ORDER BY similarity DESC, c.id LIMIT ?`,
		)
		.all(vectorBytes(result.vectors[0]!), project.id, MAX_CLAIMS * 4) as { id: number; similarity: number }[];
	return rows.filter((row) => row.similarity >= MIN_SIMILARITY).flatMap((row) => byId(store, row.id));
}

// Claims sharing at least two of the message's meaningful words, most shared first.
function wordedClaims(store: MemoryStore, project: Project, message: string): ClaimRow[] {
	const words = meaningful(message);
	if (words.size < MIN_SHARED_WORDS) return [];
	const match = [...words].map((word) => `"${word}"`).join(" OR ");
	const ids = (
		store.db
			.prepare("SELECT rowid AS id FROM claims_fts WHERE claims_fts MATCH ? ORDER BY bm25(claims_fts) LIMIT ?")
			.all(match, MAX_CLAIMS * 8) as { id: number }[]
	).map((row) => row.id);
	if (ids.length === 0) return [];
	const claims = selectClaims(store.db, `c.id IN (${ids.map(() => "?").join(",")}) AND ${LIVE}`, ...ids, project.id);
	const shared = (claim: ClaimRow) =>
		[...meaningful(`${claim.subjectTitle} ${claim.statement}`)].filter((word) => words.has(word)).length;
	return claims
		.map((claim) => ({ claim, shared: shared(claim) }))
		.filter((each) => each.shared >= MIN_SHARED_WORDS)
		.sort((a, b) => b.shared - a.shared || ids.indexOf(a.claim.id) - ids.indexOf(b.claim.id))
		.map((each) => each.claim);
}

function byId(store: MemoryStore, id: number): ClaimRow[] {
	return selectClaims(store.db, "c.id = ?", id);
}

// Words that say little about a topic: they match nearly every claim.
const FILLER = new Set(
	"the and for are but not you your yours with this that these those from have has had was were will would could should can about into over under then than them they their there here what when where which who whom why how all any each few more most other some such only own same too very just also does did doing done being been its it's our out off upon onto let lets get got make made use used using like want need please thanks thank yes okay now".split(
		" ",
	),
);

/** The lower-cased words of `text` of three letters or more that are not filler. */
function meaningful(text: string): Set<string> {
	const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
	return new Set(words.filter((word) => word.length >= 3 && !FILLER.has(word)));
}
