// The memory brief: what earlier sessions concluded about the session's project and about the user, as a short
// system prompt section at the start of a session's context. Ranked from the store's live claims, without a model.
import { existsSync } from "node:fs";
import { type Project, projectOf } from "./project.ts";
import { type ClaimKind, type ClaimRow, type MemoryStore, memoryPath, openMemory, selectClaims } from "./store.ts";

// The brief rides in every request of the session: a dozen claims say what matters without crowding the context.
const MAX_CLAIMS = 12;

/** A brief's text and the claims it lists. */
export type Brief = { readonly text: string; readonly ids: readonly number[] };

/**
 * The brief for `project`: its live claims and the user's global ones, those the user said or confirmed first, then
 * decisions, preferences and facts, newest first, at most 12; undefined when memory holds none.
 */
export function memoryBrief(store: MemoryStore, project: Project): Brief | undefined {
	const live = selectClaims(
		store.db,
		"c.status IN ('confirmed', 'proposed') AND (c.project IS NULL OR c.project = ?)",
		project.id,
	);
	const chosen = [...live].sort(byStrength).slice(0, MAX_CLAIMS);
	if (chosen.length === 0) return undefined;
	const own = chosen.filter((claim) => claim.project !== null);
	const user = chosen.filter((claim) => claim.project === null);
	const text = [
		"Memory from earlier sessions. A claim can be out of date: check it before you rely on it. `await memory.get(id)` gives a claim's quotes and history, `await memory.search(query)` finds more.",
		...(own.length === 0 ? [] : [`For ${project.name}:`, ...own.map(claimLine)]),
		...(user.length === 0 ? [] : ["About you:", ...user.map(claimLine)]),
	].join("\n");
	return { text, ids: chosen.map((claim) => claim.id) };
}

/** The brief of each working folder's project, read once per session: a stable prompt keeps the provider's cache. */
export function sessionBriefs(home: string): (cwd: string) => Promise<Brief | undefined> {
	const briefs = new Map<string, Promise<Brief | undefined>>();
	return (cwd) => {
		let brief = briefs.get(cwd);
		if (brief === undefined) {
			brief = readBrief(home, cwd);
			briefs.set(cwd, brief);
		}
		return brief;
	};
}

// A home without memory gets no brief, and no store is made for one.
async function readBrief(home: string, cwd: string): Promise<Brief | undefined> {
	const file = memoryPath(home);
	if (!existsSync(file)) return undefined;
	const project = await projectOf(cwd);
	const store = openMemory(file);
	try {
		return memoryBrief(store, project);
	} finally {
		store.close();
	}
}

const KIND_ORDER: Readonly<Record<ClaimKind, number>> = { decision: 0, preference: 1, fact: 2 };

// What the user said or confirmed outranks what an agent observed; then decisions, which steer work most; then the newest.
function byStrength(a: ClaimRow, b: ClaimRow): number {
	return (
		Number(isUsers(b)) - Number(isUsers(a)) ||
		KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
		b.updatedAt - a.updatedAt ||
		b.id - a.id
	);
}

/** Whether the user said or confirmed `claim`. */
export function isUsers(claim: ClaimRow): boolean {
	return claim.source === "user" || claim.status === "confirmed";
}

/** `claim` as a line of a brief or a recall: its statement, kind, who said it, and its id. */
export function claimLine(claim: ClaimRow): string {
	return `- ${claim.statement.replace(/\s+/g, " ").trim()} (${claim.kind}${isUsers(claim) ? ", you said it" : ""}; #${claim.id})`;
}
