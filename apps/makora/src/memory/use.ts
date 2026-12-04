// Use: how often sessions read each claim (the `reads` log, written by search and recall), which ranks claims of a
// brief and lets an unused observed claim fall out of what memory shows unasked.
import type { ClaimRow, MemoryStore } from "./store.ts";

/** How far back reads count, and how old an unread observed claim must be to count as unused. */
export const USE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/** How each claim was read since `now - USE_WINDOW_MS`: its count of reads in that time. */
export function recentReads(store: MemoryStore, now: number): ReadonlyMap<number, number> {
	const rows = store.db
		.prepare("SELECT claim, count(*) AS reads FROM reads WHERE at >= ? GROUP BY claim")
		.all(now - USE_WINDOW_MS) as { claim: number; reads: number }[];
	return new Map(rows.map((row) => [row.claim, row.reads]));
}

/**
 * Whether `claim` is unused: observed, not confirmed, older than the window, and not read in it. What the user said or
 * confirmed never counts as unused.
 */
export function isUnused(claim: ClaimRow, reads: ReadonlyMap<number, number>, now: number): boolean {
	return (
		claim.source === "observed" &&
		claim.status === "proposed" &&
		claim.createdAt < now - USE_WINDOW_MS &&
		(reads.get(claim.id) ?? 0) === 0
	);
}
