// The consolidation dream: each claim saved since the last one is compared with the most similar older claims, the
// dreamer labels each pair, and each label applies to its pair. Claims are never rewritten: a claim is merged into
// another, marks others possibly outdated, opens conflicts, or moves next to a close claim's subject.
import { checkAnchors } from "./anchors.ts";
import type { DreamRun, DreamStatus } from "./dream.ts";
import {
	type Label,
	type Labeler,
	type PairClaim,
	pairMessage,
	parseLabel,
	type Relation,
	shouldEscalate,
} from "./dreamer.ts";
import type { EmbedConfig } from "./embed.ts";
import { embedPendingClaims, ftsQuery } from "./search.ts";
import { type ClaimRow, type MemoryStore, selectClaims } from "./store.ts";
import { isUnused, recentReads } from "./use.ts";

/** What a consolidation needs: the dreamer, and the stronger model a pair it may have got wrong goes to. */
export interface ConsolidateWork {
	readonly kind: "consolidate";
	readonly labeler: Labeler;
	/** Off with `memory.escalate: false`, or for a dreamer that reports no odds. */
	readonly escalate?: { readonly labeler: Labeler; readonly name: string };
}

/** One older claim a new claim is compared with; `similarity` is undefined when words ranked it. */
interface Candidate {
	readonly claim: ClaimRow;
	readonly similarity: number | undefined;
}

/** One pair's label, as it applies to the older claim of the pair. */
type Effect =
	| { readonly kind: "merge"; readonly into: number; readonly how: "same" | "refines"; readonly reason: string }
	| { readonly kind: "update"; readonly old: number; readonly reason: string }
	| {
			readonly kind: "conflict";
			readonly other: number;
			readonly reason: string;
			/** The dreamer said refines or updates, but an observed claim may not replace what the user said. */
			readonly byTrustRule: boolean;
	  };

type Merge = Extract<Effect, { kind: "merge" }>;
type Update = Extract<Effect, { kind: "update" }>;
type Conflict = Extract<Effect, { kind: "conflict" }>;

/**
 * What consolidating one claim decided: every pair's effect, with at most one merge (the strongest), or else a move
 * next to a very close claim's subject. The updates and conflicts apply to the claim that stays live: the one it was
 * merged into, or itself.
 */
type Plan = {
	readonly merge: Merge | undefined;
	readonly updates: readonly Update[];
	readonly conflicts: readonly Conflict[];
	readonly group: { readonly like: number; readonly subject: number; readonly title: string } | undefined;
};

// The live claims of a project and the global ones.
const LIVE = "c.status IN ('confirmed', 'proposed') AND (c.project IS NULL OR c.project = ?)";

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
	const escalated: string[] = [];
	for (const [index, claim] of pending.entries()) {
		run.step(`consolidating claim ${claim.id}, ${index + 1} of ${pending.length}`);
		const labeled: (Candidate & { readonly label: Label })[] = [];
		for (const candidate of candidates(store, claim, ranking)) {
			const sameSession = candidate.claim.session !== null && candidate.claim.session === claim.session;
			const message = pairMessage(
				pairClaim(store, candidate.claim),
				pairClaim(store, claim),
				sameSession ? "same session" : "a later session",
			);
			const reply = await work.labeler(message);
			run.spend(reply.usage);
			let label = parseLabel(reply.text);
			if (work.escalate !== undefined && shouldEscalate(reply.odds)) {
				const judged = await work.escalate.labeler(message);
				run.spend(judged.usage);
				const second = parseLabel(judged.text);
				escalated.push(`#${claim.id} vs #${candidate.claim.id}: ${relationOf(label)} → ${relationOf(second)}`);
				if (second.kind === "label") label = second;
			}
			if (label.kind === "unparsed")
				unparsed.push(`#${claim.id} vs #${candidate.claim.id}: "${clip(label.text, 80)}"`);
			labeled.push({ ...candidate, label });
		}
		const plan = decide(claim, labeled);
		applyPlan(store, claim, plan, run.now());
		for (const name of planNames(plan)) counts.set(name, (counts.get(name) ?? 0) + 1);
		lines.push(`#${claim.id} "${clip(claim.statement, 60)}": ${describePlan(plan)}`);
	}
	run.step("checking code anchors");
	const stale = await checkAnchors(store, dream.project, dream.cwd);
	const reads = recentReads(store, run.now());
	const unused = selectClaims(store.db, LIVE, dream.project).filter((claim) => isUnused(claim, reads, run.now()));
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
			`Pairs the dreamer may have got wrong, labelled again by ${work.escalate?.name ?? "a stronger model"} (${escalated.length}):`,
			escalated,
		),
		...listed(
			`Unused: observed, unconfirmed, and read by no session in 90 days; left out of the brief and recall (${unused.length}):`,
			unused.map((claim) => `#${claim.id} "${clip(claim.statement, 60)}"`),
		),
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

function relationOf(label: Label): string {
	return label.kind === "label" ? label.relation : "unparsed";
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

// The strongest merge wins, whichever candidate it came from; candidates are in similarity order, so a tie goes to the
// most similar.
const MERGES: readonly Relation[] = ["same", "refines"];

/**
 * The plan for `claim` from its labelled candidates. Each pair's label applies: same or refines merges (the strongest
 * one only: a claim merges into one claim), updates marks the older claim possibly outdated, contradicts opens a
 * conflict. The trust rule holds per pair: an observed claim never refines or updates one the user said, it
 * contradicts it instead. A claim with no such label moves next to the closest candidate when that one is close enough.
 */
function decide(claim: ClaimRow, labeled: readonly (Candidate & { readonly label: Label })[]): Plan {
	const effects = labeled.flatMap((each) => effectOf(claim, each));
	const merges = effects.filter((effect): effect is Merge => effect.kind === "merge");
	const merge = MERGES.flatMap((how) => merges.filter((each) => each.how === how))[0];
	// The claim it merges into is not also updated or contradicted by it: the merge says what holds between them.
	const updates = effects.filter((effect): effect is Update => effect.kind === "update" && effect.old !== merge?.into);
	const conflicts = effects.filter(
		(effect): effect is Conflict => effect.kind === "conflict" && effect.other !== merge?.into,
	);
	const plan = { merge, updates, conflicts, group: undefined };
	if (merge !== undefined || updates.length > 0 || conflicts.length > 0) return plan;
	const top = labeled[0];
	if (top?.similarity !== undefined && top.similarity >= GROUP_SIMILARITY && top.claim.subject !== claim.subject)
		return { ...plan, group: { like: top.claim.id, subject: top.claim.subject, title: top.claim.subjectTitle } };
	return plan;
}

/** What one pair's label does to its older claim, if anything. */
function effectOf(claim: ClaimRow, pair: Candidate & { readonly label: Label }): Effect[] {
	const { label } = pair;
	if (label.kind !== "label" || label.relation === "distinct") return [];
	const { relation, reason } = label;
	const old = pair.claim;
	const distrusted =
		(relation === "refines" || relation === "updates") && old.source === "user" && claim.source === "observed";
	if (distrusted) return [{ kind: "conflict", other: old.id, reason, byTrustRule: true }];
	switch (relation) {
		case "same":
		case "refines":
			return [{ kind: "merge", into: old.id, how: relation, reason }];
		case "updates":
			return [{ kind: "update", old: old.id, reason }];
		case "contradicts":
			return [{ kind: "conflict", other: old.id, reason, byTrustRule: false }];
	}
}

// One claim's plan and its consolidated_at, in one transaction.
function applyPlan(store: MemoryStore, claim: ClaimRow, plan: Plan, now: number): void {
	const { db } = store;
	const live = plan.merge?.into ?? claim.id;
	db.exec("BEGIN IMMEDIATE");
	try {
		if (plan.merge !== undefined) {
			db.prepare(
				"UPDATE claims SET status = 'merged', merged_into = ?, merge_kind = ?, updated_at = ? WHERE id = ?",
			).run(plan.merge.into, plan.merge.how, now, claim.id);
		}
		const outdate = db.prepare(
			"UPDATE claims SET status = 'possibly-outdated', superseded_by = ?, updated_at = ? WHERE id = ?",
		);
		for (const update of plan.updates) outdate.run(live, now, update.old);
		const open = db.prepare(
			`SELECT 1 FROM conflicts WHERE status = 'open' AND ((claim = ? AND other = ?) OR (claim = ? AND other = ?))`,
		);
		const conflict = db.prepare("INSERT INTO conflicts (claim, other, reason, created_at) VALUES (?, ?, ?, ?)");
		for (const each of plan.conflicts) {
			if (open.get(each.other, live, live, each.other) !== undefined) continue;
			const reason = each.byTrustRule
				? `The user said the older claim; the newer one was only observed. ${each.reason}`.trim()
				: each.reason || "the dreamer found them in conflict";
			conflict.run(each.other, live, reason, now);
		}
		if (plan.group !== undefined) {
			// Its vector keeps the old subject's title: dropping it would hide the claim from the candidates of the
			// claims after it in this dream, and the new subject was chosen for being this close.
			db.prepare("UPDATE claims SET subject = ?, updated_at = ? WHERE id = ?").run(
				plan.group.subject,
				now,
				claim.id,
			);
		}
		db.prepare("UPDATE claims SET consolidated_at = ? WHERE id = ?").run(now, claim.id);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

/** The tally names of what a plan did; distinct when it did nothing. */
function planNames(plan: Plan): string[] {
	const names = [
		...(plan.merge === undefined ? [] : [plan.merge.how]),
		...plan.updates.map(() => "update"),
		...plan.conflicts.map(() => "conflict"),
		...(plan.group === undefined ? [] : ["group"]),
	];
	return names.length === 0 ? ["distinct"] : names;
}

function describePlan(plan: Plan): string {
	const parts = [
		...(plan.merge === undefined
			? []
			: [`${plan.merge.how === "same" ? "same as" : "refines"} #${plan.merge.into}, merged into it`]),
		...plan.updates.map((update) => `updates #${update.old}, which is now possibly outdated`),
		...plan.conflicts.map(
			(each) =>
				`conflicts with #${each.other}${each.byTrustRule ? " (the user said the older one)" : ""}: ${each.reason}`,
		),
		...(plan.group === undefined ? [] : [`distinct; moved to "${plan.group.title}" next to #${plan.group.like}`]),
	];
	return parts.length === 0 ? "distinct" : parts.join("; ");
}

function clip(text: string, length: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= length ? line : `${line.slice(0, length - 1)}…`;
}
