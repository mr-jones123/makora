// The consolidation dream: each claim saved since the last one is compared with the most similar older claims, the
// dreamer labels each pair, and the strongest label decides what changes. Claims are never rewritten: a claim is merged
// into another, marks another possibly outdated, opens a conflict, or moves next to a close claim's subject.
import { checkAnchors } from "./anchors.ts";
import type { DreamRun, DreamStatus } from "./dream.ts";
import { type Label, type Labeler, type PairClaim, pairMessage, parseLabel, type Relation } from "./dreamer.ts";
import type { EmbedConfig } from "./embed.ts";
import { embedPendingClaims, ftsQuery } from "./search.ts";
import { type ClaimRow, type MemoryStore, selectClaims } from "./store.ts";

/** What a consolidation needs: the dreamer. */
export interface ConsolidateWork {
	readonly kind: "consolidate";
	readonly labeler: Labeler;
}

/** One older claim a new claim is compared with; `similarity` is undefined when words ranked it. */
export interface Candidate {
	readonly claim: ClaimRow;
	readonly similarity: number | undefined;
}

/** What consolidating one claim decided. */
export type Decision =
	| { readonly kind: "merge"; readonly into: number; readonly how: "same" | "refines"; readonly reason: string }
	| { readonly kind: "update"; readonly old: number; readonly reason: string }
	| {
			readonly kind: "conflict";
			readonly other: number;
			readonly reason: string;
			/** The dreamer said refines or updates, but an observed claim may not replace what the user said. */
			readonly byTrustRule: boolean;
	  }
	| { readonly kind: "group"; readonly like: number; readonly subject: number; readonly title: string }
	| { readonly kind: "distinct" };

// The claims a consolidation of a project takes: its own and global ones, live, not consolidated yet.
const WAITING =
	"c.consolidated_at IS NULL AND c.status IN ('confirmed', 'proposed') AND (c.project IS NULL OR c.project = ?)";

/**
 * Consolidate every claim of the dream's project (and every global one) not consolidated yet, oldest first, then check
 * the project's code anchors. Each claim's decision lands in its own transaction, so a dream that stops keeps what it
 * finished and the next one continues with the rest.
 */
export async function consolidateDream(run: DreamRun, work: ConsolidateWork): Promise<DreamStatus> {
	const { store, dream } = run;
	run.step("embedding claims");
	const ranking = await rankingFor(store, run.deps.embed);
	const pending = selectClaims(store.db, WAITING, dream.project).sort(
		(a, b) => a.createdAt - b.createdAt || a.id - b.id,
	);
	const counts = new Map<string, number>();
	const lines: string[] = [];
	const unparsed: string[] = [];
	for (const [index, claim] of pending.entries()) {
		run.step(`consolidating claim ${claim.id}, ${index + 1} of ${pending.length}`);
		const labeled: (Candidate & { readonly label: Label })[] = [];
		for (const candidate of candidates(store, claim, ranking)) {
			const sameSession = candidate.claim.session !== null && candidate.claim.session === claim.session;
			const reply = await work.labeler(
				pairMessage(
					pairClaim(store, candidate.claim),
					pairClaim(store, claim),
					sameSession ? "same session" : "a later session",
				),
			);
			run.spend(reply.usage);
			const label = parseLabel(reply.text);
			if (label.kind === "unparsed")
				unparsed.push(`#${claim.id} vs #${candidate.claim.id}: "${clip(label.text, 80)}"`);
			labeled.push({ ...candidate, label });
		}
		const decision = decide(claim, labeled);
		applyDecision(store, claim, decision, run.now());
		const name = decision.kind === "merge" ? decision.how : decision.kind;
		counts.set(name, (counts.get(name) ?? 0) + 1);
		lines.push(`#${claim.id} "${clip(claim.statement, 60)}": ${describeDecision(decision)}`);
	}
	run.step("checking code anchors");
	const stale = await checkAnchors(store, dream.project, dream.cwd);
	const tally = ["same", "refines", "update", "conflict", "group", "distinct"]
		.map((name) => `${counts.get(name) ?? 0} ${TALLY_NAMES[name]}`)
		.join(", ");
	const report = [
		pending.length === 0
			? "No saved claim waits to be consolidated."
			: `Consolidated ${pending.length} claim(s) with ${dream.model ?? "the dreamer"}: ${tally}.`,
		...(ranking.kind === "words" && pending.length > 0
			? [`Candidates were ranked by words, not meaning: ${ranking.reason}.`]
			: []),
		...lines.map((line) => `- ${line}`),
		...listed(`Labels that did not parse, counted as distinct (${unparsed.length}):`, unparsed),
		...listed(
			`Code changed since these claims were saved; check them (${stale.length}):`,
			stale.map(
				(each) =>
					`#${each.claim} "${clip(each.statement, 60)}": ${each.path} changed in ${each.changedBy.slice(0, 7)}`,
			),
		),
	];
	run.finish("completed", { report: report.join("\n") });
	return "completed";
}

function listed(title: string, items: readonly string[]): string[] {
	return items.length === 0 ? [] : [title, ...items.map((item) => `- ${item}`)];
}

const TALLY_NAMES: Readonly<Record<string, string>> = {
	same: "same",
	refines: "refined",
	update: "updated an older claim",
	conflict: "in conflict",
	group: "regrouped",
	distinct: "distinct",
};

/** Whether a claim of `project`, or a global one, waits to be consolidated. */
export function dreamWaiting(store: MemoryStore, project: string): boolean {
	return store.db.prepare(`SELECT 1 FROM claims c WHERE ${WAITING} LIMIT 1`).get(project) !== undefined;
}

/** How candidates are ranked: by embeddings, or by words when there are none. */
type Ranking = { readonly kind: "vectors" } | { readonly kind: "words"; readonly reason: string };

// Every claim gets its vector first, so each candidate search compares vectors of one model.
async function rankingFor(store: MemoryStore, embed: EmbedConfig | undefined): Promise<Ranking> {
	if (embed === undefined) return { kind: "words", reason: "embeddings are off" };
	const result = await embedPendingClaims(store, embed);
	return result.note === undefined ? { kind: "vectors" } : { kind: "words", reason: result.note };
}

// At most this many candidates per claim, as the dreamer's training pairs were drawn.
const CANDIDATES = 4;
// Pairs less similar than this are distinct in nearly every labelled pair, and cost a call each.
const MIN_SIMILARITY = 0.45;
// A claim distinct from everything but this close to a claim belongs on that claim's page.
const GROUP_SIMILARITY = 0.75;

// The candidates' eligibility: older, live, not merged, and in the claim's project or global.
const ELIGIBLE = `c.id != ? AND c.status IN ('confirmed', 'proposed') AND (c.project IS NULL OR c.project = ?)
	AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))`;

/** The older claims `claim` is compared with, most similar first. */
function candidates(store: MemoryStore, claim: ClaimRow, ranking: Ranking): Candidate[] {
	const eligible = [claim.id, claim.project, claim.createdAt, claim.createdAt, claim.id];
	if (ranking.kind === "vectors") {
		const rows = store.db
			.prepare(
				`SELECT c.id, 1 - vec_distance_cosine(v.embedding, (SELECT embedding FROM claims_vec WHERE claim = ?)) AS similarity
				FROM claims c JOIN claims_vec v ON v.claim = c.id WHERE ${ELIGIBLE} ORDER BY similarity DESC, c.id LIMIT ?`,
			)
			.all(BigInt(claim.id), ...eligible, CANDIDATES) as { id: number; similarity: number }[];
		const close = rows.filter((row) => row.similarity >= MIN_SIMILARITY);
		return close.map((row) => ({ claim: claimById(store, row.id), similarity: row.similarity }));
	}
	const match = ftsQuery(`${claim.subjectTitle}: ${claim.statement}`);
	if (match === undefined) return [];
	const ranked = store.db
		.prepare("SELECT rowid AS id FROM claims_fts WHERE claims_fts MATCH ? ORDER BY bm25(claims_fts) LIMIT 50")
		.all(match) as { id: number }[];
	const ids = ranked.map((row) => row.id);
	if (ids.length === 0) return [];
	const allowed = new Map(
		selectClaims(store.db, `c.id IN (${ids.map(() => "?").join(",")}) AND ${ELIGIBLE}`, ...ids, ...eligible).map(
			(row) => [row.id, row],
		),
	);
	return ids
		.flatMap((id) => {
			const row = allowed.get(id);
			return row === undefined ? [] : [{ claim: row, similarity: undefined }];
		})
		.slice(0, CANDIDATES);
}

function claimById(store: MemoryStore, id: number): ClaimRow {
	return selectClaims(store.db, "c.id = ?", id)[0]!;
}

/** `claim` as the dreamer is shown it, with the quotes that were found. */
function pairClaim(store: MemoryStore, claim: ClaimRow): PairClaim {
	const quotes = store.db
		.prepare(
			`SELECT ev.quote FROM evidence ev JOIN claim_versions v ON v.id = ev.version
			WHERE v.claim = ? AND ev.episode IS NOT NULL ORDER BY ev.id`,
		)
		.all(claim.id) as { quote: string }[];
	return {
		kind: claim.kind,
		source: claim.source,
		createdAt: claim.createdAt,
		subject: claim.subjectTitle,
		statement: claim.statement,
		quotes: quotes.map((row) => row.quote),
	};
}

// Stronger relations win, whichever candidate they came from; candidates are in similarity order, so a tie goes to
// the most similar.
const PRIORITY: readonly Relation[] = ["same", "refines", "updates", "contradicts"];

/**
 * The decision for `claim` from its labelled candidates: the strongest label, by priority same > refines > updates >
 * contradicts, with the trust rule that an observed claim never refines or updates one the user said (it contradicts
 * it instead); else grouping under the closest candidate's subject when that one is close enough.
 */
export function decide(claim: ClaimRow, labeled: readonly (Candidate & { readonly label: Label })[]): Decision {
	for (const relation of PRIORITY) {
		const chosen = labeled.find((each) => each.label.kind === "label" && each.label.relation === relation);
		if (chosen === undefined || chosen.label.kind !== "label") continue;
		const { reason } = chosen.label;
		const old = chosen.claim;
		const distrusted =
			(relation === "refines" || relation === "updates") && old.source === "user" && claim.source === "observed";
		if (distrusted) return { kind: "conflict", other: old.id, reason, byTrustRule: true };
		switch (relation) {
			case "same":
			case "refines":
				return { kind: "merge", into: old.id, how: relation, reason };
			case "updates":
				return { kind: "update", old: old.id, reason };
			default:
				return { kind: "conflict", other: old.id, reason, byTrustRule: false };
		}
	}
	const top = labeled[0];
	if (top?.similarity !== undefined && top.similarity >= GROUP_SIMILARITY && top.claim.subject !== claim.subject)
		return { kind: "group", like: top.claim.id, subject: top.claim.subject, title: top.claim.subjectTitle };
	return { kind: "distinct" };
}

// One claim's decision and its consolidated_at, in one transaction.
function applyDecision(store: MemoryStore, claim: ClaimRow, decision: Decision, now: number): void {
	const { db } = store;
	db.exec("BEGIN IMMEDIATE");
	try {
		switch (decision.kind) {
			case "merge":
				db.prepare(
					"UPDATE claims SET status = 'merged', merged_into = ?, merge_kind = ?, updated_at = ? WHERE id = ?",
				).run(decision.into, decision.how, now, claim.id);
				break;
			case "update":
				db.prepare(
					"UPDATE claims SET status = 'possibly-outdated', superseded_by = ?, updated_at = ? WHERE id = ?",
				).run(claim.id, now, decision.old);
				break;
			case "conflict":
				db.prepare("INSERT INTO conflicts (claim, other, reason, created_at) VALUES (?, ?, ?, ?)").run(
					decision.other,
					claim.id,
					decision.byTrustRule
						? `The user said the older claim; the newer one was only observed. ${decision.reason}`.trim()
						: decision.reason || "the dreamer found them in conflict",
					now,
				);
				break;
			case "group":
				// Its vector keeps the old subject's title: dropping it would hide the claim from the candidates of the
				// claims after it in this dream, and the new subject was chosen for being this close.
				db.prepare("UPDATE claims SET subject = ?, updated_at = ? WHERE id = ?").run(
					decision.subject,
					now,
					claim.id,
				);
				break;
			case "distinct":
				break;
		}
		db.prepare("UPDATE claims SET consolidated_at = ? WHERE id = ?").run(now, claim.id);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

function describeDecision(decision: Decision): string {
	switch (decision.kind) {
		case "merge":
			return `${decision.how === "same" ? "same as" : "refines"} #${decision.into}, merged into it`;
		case "update":
			return `updates #${decision.old}, which is now possibly outdated`;
		case "conflict":
			return `conflicts with #${decision.other}${decision.byTrustRule ? " (the user said the older one)" : ""}: ${decision.reason}`;
		case "group":
			return `distinct; moved to "${decision.title}" next to #${decision.like}`;
		case "distinct":
			return "distinct";
	}
}

function clip(text: string, length: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= length ? line : `${line.slice(0, length - 1)}…`;
}
