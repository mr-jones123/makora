// The `memory` tool behind `await memory.search(...)`, `await memory.get(id)` and `await memory.save(...)` in a cell:
// what earlier sessions of this project concluded, from memory.sqlite, with each read logged so a dream can tell what
// memory is used for, and the claims this session saves.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { SessionMeta } from "../sessions.ts";
import type { EmbedConfig } from "./embed.ts";
import { ingestSession } from "./ingest.ts";
import { headCommit, projectOf } from "./project.ts";
import { saveClaim } from "./save.ts";
import { search } from "./search.ts";
import { type MemoryStore, memoryPath, openMemory, selectClaims } from "./store.ts";

/** Where the tool finds memory and embeddings. */
export interface MemoryToolOptions {
	readonly home: string;
	/** The cwd of a conversation whose agent sets none. */
	readonly defaultCwd: string;
	/** Read at each call, so a settings change applies without a restart. */
	readonly embed: () => EmbedConfig;
	/** The session whose turns a save copies into memory to find its quote; undefined for an ephemeral session. */
	readonly session: () => { readonly sessionsDir: string; readonly meta: SessionMeta } | undefined;
}

const MemoryParameters = union([
	obj({
		action: lit("search"),
		query: str({ minLength: 1 }),
		limit: opt(int({ minimum: 1, maximum: 50 })),
		episodes: opt(bool()),
	}),
	obj({ action: lit("get"), id: int() }),
	obj({
		action: lit("save"),
		statement: str({ minLength: 1 }),
		kind: opt(union([lit("fact"), lit("decision"), lit("preference")])),
		subject: opt(str()),
		scope: opt(union([lit("project"), lit("global")])),
		quote: opt(str()),
		files: opt(arr(str())),
		said_by_user: opt(bool()),
		user_asked: opt(bool()),
	}),
]);

// An episode is a raw turn; search shows its opening, and `get` is for claims.
const EPISODE_CHARS = 600;

/** The `memory` tool for one session, callable from cells only. */
export function createMemoryTool(options: MemoryToolOptions): ToolRegistration<typeof MemoryParameters> {
	return defineTool({
		name: "memory",
		description:
			"Search what earlier sessions of this project concluded, read one claim with its history and evidence, or save a claim. Save sparingly: a preference the user stated, a decision with its reason, a non-obvious fact you verified. Never file contents or step-by-step progress.",
		parameters: MemoryParameters,
		// Programs read the hits or the claim as data; their shape is this module's own.
		structuredOutputSchema: unknown(),
		callers: ["tools"],
		async execute(args, api, context) {
			const cwd = (await api.agent(context)).cwd ?? options.defaultCwd;
			const store = openMemory(memoryPath(options.home));
			try {
				if (args.action === "get") return result(claimDetail(store, args.id));
				const project = await projectOf(cwd);
				if (args.action === "save") {
					const session = options.session();
					// The quote is looked up in the session's turns, so they are copied in first.
					if (session !== undefined) await ingestSession(store, session.sessionsDir, session.meta, project);
					return result(
						saveClaim(
							store,
							{
								statement: args.statement,
								kind: args.kind ?? "fact",
								subject: args.subject,
								scope: args.scope ?? "project",
								quote: args.quote,
								files: args.files ?? [],
								saidByUser: args.said_by_user ?? false,
								userAsked: args.user_asked ?? false,
							},
							{ project: project.id, session: session?.meta.id, commit: await headCommit(cwd), now: api.now() },
						),
					);
				}
				const found = await search(store, args.query, {
					project: project.id,
					limit: args.limit ?? 8,
					episodes: args.episodes ?? false,
					embed: options.embed(),
				});
				const now = api.now();
				const logRead = store.db.prepare("INSERT INTO reads (claim, at) VALUES (?, ?)");
				const hits = found.hits.map((hit) => {
					if (hit.kind === "episode")
						return {
							kind: "episode",
							id: hit.id,
							session: hit.session,
							role: hit.role,
							text: hit.text.slice(0, EPISODE_CHARS),
						};
					logRead.run(hit.claim.id, now);
					const { claim } = hit;
					return {
						kind: "claim",
						id: claim.id,
						subject: claim.subjectTitle,
						type: claim.kind,
						status: claim.status,
						statement: claim.statement,
					};
				});
				return result(found.note === undefined ? { hits } : { hits, note: found.note });
			} finally {
				store.close();
			}
		},
	});
}

// node:sqlite types a row's values as including bigint and bytes, which JSON has not; the columns read here are text
// and numbers, and the round trip makes the value plain JSON for the result.
function result(value: object) {
	const data = JSON.parse(JSON.stringify(value));
	return { output: [{ type: "text" as const, text: JSON.stringify(data) }], structuredOutput: data };
}

// One claim as `memory.get` returns it: what it says now, every earlier wording, its quotes, and its disputes.
function claimDetail(store: MemoryStore, id: number) {
	const [claim] = selectClaims(store.db, "c.id = ?", id);
	if (claim === undefined) throw new Error(`no claim ${id} in memory`);
	const versions = store.db
		.prepare(
			"SELECT statement, status, recorded_at AS recordedAt, retracted_at AS retractedAt FROM claim_versions WHERE claim = ? ORDER BY id",
		)
		.all(id);
	const evidence = store.db
		.prepare(
			`SELECT ev.quote, ev.polarity, e.session, ev.episode IS NULL AS missing FROM evidence ev
			JOIN claim_versions v ON v.id = ev.version LEFT JOIN episodes e ON e.id = ev.episode WHERE v.claim = ? ORDER BY ev.id`,
		)
		.all(id);
	const merged = store.db
		.prepare("SELECT id, statement, merge_kind AS mergeKind FROM claims WHERE merged_into = ? ORDER BY id")
		.all(id);
	const anchors = store.db
		.prepare('SELECT path, "commit", changed_by AS changedBy FROM anchors WHERE claim = ?')
		.all(id);
	const conflicts = store.db
		.prepare("SELECT claim, other, reason, status FROM conflicts WHERE claim = ? OR other = ? ORDER BY id")
		.all(id, id);
	return {
		id: claim.id,
		subject: claim.subjectTitle,
		type: claim.kind,
		status: claim.status,
		statement: claim.statement,
		origin: claim.origin,
		source: claim.source,
		supersededBy: claim.supersededBy,
		mergedInto: claim.mergedInto,
		merged: merged.map((row) => ({ ...row })),
		anchors: anchors.map((row) => ({ ...row })),
		versions: versions.map((row) => ({ ...row })),
		evidence: evidence.map((row) => ({ ...row, missing: row.missing === 1 })),
		conflicts: conflicts.map((row) => ({ ...row })),
	};
}
