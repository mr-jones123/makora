// Saving a claim from a session: `memory.save(...)` in a cell. Saving owns a claim's text; a later dream only relates
// it to other claims. The quote backing it is looked up in the session's turns, copied into memory just before.
import type { DatabaseSync } from "node:sqlite";
import { SecretMasker } from "../repl/secrets.ts";
import { normalizeQuote, subjectFor } from "./dream-ops.ts";
import type { ClaimKind, ClaimOrigin, ClaimSource, ClaimStatus, MemoryStore } from "./store.ts";

/** What the agent asked to remember, as the `memory` tool's `save` action takes it. */
export interface SaveRequest {
	readonly statement: string;
	readonly kind: ClaimKind;
	/** A short title for the claim's wiki page; without one, the claim goes under its kind's page until a dream groups it. */
	readonly subject: string | undefined;
	readonly scope: "project" | "global";
	/** Exact text from this conversation backing the claim. */
	readonly quote: string | undefined;
	/** Repository-relative paths the claim is about. */
	readonly files: readonly string[];
	/** The user stated it. */
	readonly saidByUser: boolean;
	/** The user asked to remember it. */
	readonly userAsked: boolean;
}

/** Where a save happens: the project, the session whose turns are in memory (none when ephemeral), and HEAD. */
export interface SaveContext {
	readonly project: string;
	readonly session: string | undefined;
	/** HEAD of the repository at save time; empty outside git. */
	readonly commit: string;
	readonly now: number;
}

/** A saved claim, and whether its quote was found in the session. */
export interface Saved {
	readonly id: number;
	readonly status: ClaimStatus;
	readonly subject: string;
	readonly evidence: "found" | "missing" | "none";
}

/** Recorded on the first version of a saved claim, as a dream records its prompt version. */
const SAVE_VERSION = "save-1";

// Without a subject, a claim waits on its kind's page; the consolidation dream moves it next to a close claim.
const KIND_SUBJECTS: Readonly<Record<ClaimKind, string>> = {
	fact: "Facts",
	decision: "Decisions",
	preference: "Preferences",
};

/**
 * Save `request` as a new claim in one transaction: the claim, its first version, its evidence (found in the session's
 * episodes, else kept with no episode and so marked missing), and its anchors. A claim the user asked for is confirmed
 * and the user's own; any other is the agent's proposal.
 */
export function saveClaim(store: MemoryStore, given: SaveRequest, context: SaveContext): Saved {
	const { db } = store;
	// Masked like the turns it was said in, so a quote of a masked turn still matches it.
	const masker = new SecretMasker();
	const mask = (text: string | undefined) => (text === undefined ? undefined : masker.mask(text));
	const request = {
		...given,
		statement: masker.mask(given.statement),
		subject: mask(given.subject),
		quote: mask(given.quote),
	};
	const origin: ClaimOrigin = request.userAsked ? "user" : "agent";
	const source: ClaimSource = request.saidByUser || request.userAsked ? "user" : "observed";
	const status: ClaimStatus = request.userAsked ? "confirmed" : "proposed";
	const project = request.scope === "global" ? null : context.project;
	const title = request.subject?.trim() || KIND_SUBJECTS[request.kind];
	db.exec("BEGIN IMMEDIATE");
	try {
		const subject = subjectFor(db, project, title);
		const claim = db
			.prepare(
				`INSERT INTO claims (project, subject, kind, statement, status, origin, source, session, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
			)
			.get(
				project,
				subject,
				request.kind,
				request.statement,
				status,
				origin,
				source,
				context.session ?? null,
				context.now,
				context.now,
			) as { id: number };
		const version = db
			.prepare(
				"INSERT INTO claim_versions (claim, statement, status, valid_from, recorded_at, prompt_version) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
			)
			.get(claim.id, request.statement, status, context.now, context.now, SAVE_VERSION) as { id: number };
		let evidence: Saved["evidence"] = "none";
		if (request.quote !== undefined && request.quote.trim() !== "") {
			const episode =
				context.session === undefined
					? undefined
					: findQuote(db, context.session, request.quote, request.saidByUser || request.userAsked);
			db.prepare("INSERT INTO evidence (version, episode, quote, polarity) VALUES (?, ?, ?, 'supports')").run(
				version.id,
				episode ?? null,
				request.quote,
			);
			evidence = episode === undefined ? "missing" : "found";
		}
		const anchor = db.prepare('INSERT OR IGNORE INTO anchors (claim, path, "commit") VALUES (?, ?, ?)');
		for (const file of request.files) {
			const path = file.trim().replace(/^\.\/+/, "");
			if (path !== "") anchor.run(claim.id, path, context.commit);
		}
		db.exec("COMMIT");
		return { id: claim.id, status, subject: title, evidence };
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

// The newest episode of `session` holding `quote`. The cell that saves holds the quote in its own code, so episodes
// with a `memory.save` call are skipped; a quote the user said is looked for in the user's turns first.
function findQuote(db: DatabaseSync, session: string, quote: string, userFirst: boolean): number | undefined {
	const wanted = normalizeQuote(quote);
	const episodes = db
		.prepare("SELECT id, role, text FROM episodes WHERE session = ? ORDER BY id DESC")
		.all(session) as { id: number; role: string; text: string }[];
	const holding = episodes.filter(
		(episode) => !episode.text.includes("memory.save") && normalizeQuote(episode.text).includes(wanted),
	);
	return ((userFirst ? holding.find((episode) => episode.role === "user") : undefined) ?? holding[0])?.id;
}
