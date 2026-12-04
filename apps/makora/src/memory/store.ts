// memory.sqlite: what makora remembers across sessions. Episodes are the raw turns copied out of sessions; claims are
// what dreams concluded from them, with every version, its evidence, and the conflicts between them. Search reads it
// through FTS5 and, when sqlite-vec loads, vector tables; the wiki is rendered from it and never read back.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SECRET_RULES_DIGEST, SecretMasker } from "../repl/secrets.ts";
import { loadVec } from "./vec.ts";

/** An open memory database. */
export interface MemoryStore {
	readonly db: DatabaseSync;
	/** Whether sqlite-vec loaded, so the vector tables exist and vector search runs. */
	readonly vec: boolean;
	close(): void;
}

/** What a claim says it is. */
export type ClaimKind = "fact" | "decision" | "preference";

/**
 * Where a claim is in its life. `merged` claims live on as rows behind the claim they were merged into;
 * `possibly-outdated` ones were updated by a later claim but stay readable until a person retires them.
 */
export type ClaimStatus = "proposed" | "confirmed" | "disputed" | "superseded" | "merged" | "possibly-outdated";

/** Who made a claim: the user asked to remember it, the agent saved it, or a transcript-reading dream wrote it. */
export type ClaimOrigin = "user" | "agent" | "dream";

/** Where a claim's content came from: the user said it, or it was observed in the work. */
export type ClaimSource = "user" | "observed";

/** How a merged claim relates to the claim it was merged into. */
export type MergeKind = "same" | "refines";

/** How a quote bears on a claim. */
export type Polarity = "supports" | "contradicts" | "mentions";

/** The columns of `claims`, joined with its subject. */
export interface ClaimRow {
	readonly id: number;
	/** `null` for a claim about the user that holds in every project. */
	readonly project: string | null;
	readonly subject: number;
	readonly subjectKey: string;
	readonly subjectTitle: string;
	readonly kind: ClaimKind;
	readonly statement: string;
	readonly status: ClaimStatus;
	readonly origin: ClaimOrigin;
	readonly source: ClaimSource;
	/** The session that saved it; `null` for a claim a dream wrote. */
	readonly session: string | null;
	readonly supersededBy: number | null;
	readonly mergedInto: number | null;
	readonly mergeKind: MergeKind | null;
	readonly consolidatedAt: number | null;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly checkedAt: number | null;
}

/** `<home>/memory/memory.sqlite`. */
export function memoryPath(home: string): string {
	return join(home, "memory", "memory.sqlite");
}

/** The version of the schema below; a store with another one is recreated empty. */
export const SCHEMA_VERSION = "2";

/**
 * Open the memory at `file`, creating it and its tables as needed. A store written by another schema version is
 * emptied and recreated: memory keeps no migrations. Vector tables wait for the first embedding.
 */
export function openMemory(file: string): MemoryStore {
	if (file !== ":memory:") mkdirSync(join(file, ".."), { recursive: true });
	const db = new DatabaseSync(file, { timeout: 5_000, allowExtension: true });
	// node:sqlite turns foreign keys on; they stay off through a reset, so its tables drop in any order.
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF");
	// Loaded before a reset, since dropping a vec0 table needs its module.
	const vec = loadVec(db);
	resetOtherSchema(db);
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	maskStored(db);
	return { db, vec, close: () => db.close() };
}

// The text columns that hold what sessions said, or what was derived from it.
const MASKED_COLUMNS = [
	["sessions", "title"],
	["episodes", "text"],
	["subjects", "title"],
	["claims", "statement"],
	["claim_versions", "statement"],
	["evidence", "quote"],
	["conflicts", "reason"],
	["dreams", "report"],
	["dreams", "staged"],
] as const;

/**
 * Mask the secrets of rows kept from before memory masked them, or under other rules: once per rules digest, with
 * secure_delete on and the full-text indexes rebuilt, then a WAL checkpoint, so no raw secret stays in the files.
 */
function maskStored(db: DatabaseSync): void {
	const done = db.prepare("SELECT value FROM meta WHERE key = 'masked'").get() as { value: string } | undefined;
	if (done?.value === SECRET_RULES_DIGEST) return;
	const masker = new SecretMasker();
	db.exec("PRAGMA secure_delete = ON");
	db.exec("BEGIN IMMEDIATE");
	try {
		const changed = new Set<string>();
		for (const [table, column] of MASKED_COLUMNS) {
			const rows = db
				.prepare(`SELECT rowid AS id, "${column}" AS value FROM ${table} WHERE "${column}" IS NOT NULL`)
				.all() as {
				id: number;
				value: string;
			}[];
			const update = db.prepare(`UPDATE ${table} SET "${column}" = ? WHERE rowid = ?`);
			for (const row of rows) {
				const masked = masker.mask(row.value);
				if (masked === row.value) continue;
				update.run(masked, row.id);
				changed.add(table);
			}
		}
		// A full-text index keeps the old tokens of a changed row until its segments merge; a rebuild drops them.
		if (changed.has("episodes")) db.exec("INSERT INTO episodes_fts (episodes_fts) VALUES ('rebuild')");
		if (changed.has("claims")) db.exec("INSERT INTO claims_fts (claims_fts) VALUES ('rebuild')");
		db.prepare(
			"INSERT INTO meta (key, value) VALUES ('masked', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		).run(SECRET_RULES_DIGEST);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

// Drops every table when the stored schema version is not this one. Under BEGIN IMMEDIATE, so two processes opening
// an old store at once reset it once.
function resetOtherSchema(db: DatabaseSync): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
			name: string;
			sql: string | null;
		}[];
		const hasMeta = tables.some((table) => table.name === "meta");
		const stored = hasMeta
			? (db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value
			: undefined;
		if (tables.length > 0 && stored !== SCHEMA_VERSION) {
			// Virtual tables first: dropping one drops its shadow tables, which then must not be dropped again.
			const virtual = tables.filter((table) => table.sql?.startsWith("CREATE VIRTUAL TABLE") === true);
			for (const table of virtual) db.exec(`DROP TABLE IF EXISTS "${table.name}"`);
			for (const table of tables) db.exec(`DROP TABLE IF EXISTS "${table.name}"`);
		}
		db.exec(META_TABLE);
		db.prepare(
			"INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		).run(SCHEMA_VERSION);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

/** The model and size of the stored vectors, as `<model>:<dimensions>`, or undefined before the first embedding. */
export function vectorModel(store: MemoryStore): string | undefined {
	const row = store.db.prepare("SELECT value FROM meta WHERE key = 'vectors'").get() as { value: string } | undefined;
	return row?.value;
}

/**
 * Make the vector tables hold `model`'s `dimensions`-sized vectors. Another model empties them: vec0 columns cannot
 * change size, and vectors from two models cannot be compared even at one size. The caller embeds again what it needs.
 */
export function ensureVectorTables(store: MemoryStore, model: string, dimensions: number): void {
	const wanted = `${model}:${dimensions}`;
	if (!store.vec || vectorModel(store) === wanted) return;
	const { db } = store;
	db.exec(`DROP TABLE IF EXISTS episodes_vec; DROP TABLE IF EXISTS claims_vec;
		CREATE VIRTUAL TABLE episodes_vec USING vec0(episode INTEGER PRIMARY KEY, embedding float[${dimensions}] distance_metric=cosine);
		CREATE VIRTUAL TABLE claims_vec USING vec0(claim INTEGER PRIMARY KEY, embedding float[${dimensions}] distance_metric=cosine)`);
	db.prepare(
		"INSERT INTO meta (key, value) VALUES ('vectors', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
	).run(wanted);
}

/** The claims matching `where` (an SQL condition over `c` and `s`), joined with their subjects. */
export function selectClaims(db: DatabaseSync, where: string, ...params: (string | number | null)[]): ClaimRow[] {
	const rows = db
		.prepare(
			`SELECT c.id, c.project, c.subject, s.key AS subjectKey, s.title AS subjectTitle, c.kind, c.statement, c.status,
				c.origin, c.source, c.session, c.superseded_by AS supersededBy, c.merged_into AS mergedInto,
				c.merge_kind AS mergeKind, c.consolidated_at AS consolidatedAt, c.created_at AS createdAt,
				c.updated_at AS updatedAt, c.checked_at AS checkedAt
			FROM claims c JOIN subjects s ON s.id = c.subject WHERE ${where} ORDER BY s.key, c.id`,
		)
		.all(...params);
	// The columns are this module's own schema.
	return rows as unknown as ClaimRow[];
}

// `schema` holds SCHEMA_VERSION; `vectors` the model and size of the stored vectors.
const META_TABLE = "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

const SCHEMA = `

-- A project is a repository, by its git remote, else its first commit, so every clone and worktree shares one memory.
CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	project TEXT REFERENCES projects (id),
	title TEXT,
	cwd TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	-- The session's updated_at when a completed dream last read it, and the last episode it read: a later update makes
	-- the session due again, and the next dream reads only the episodes after that one.
	dreamed_through INTEGER,
	dreamed_episode INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS episodes (
	id INTEGER PRIMARY KEY,
	session TEXT NOT NULL REFERENCES sessions (id),
	conversation TEXT NOT NULL,
	entry TEXT NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
	text TEXT NOT NULL,
	hash TEXT NOT NULL,
	-- Every session numbers its conversations and entries from 1, so only the session makes a turn unique.
	UNIQUE (session, conversation, entry)
);
CREATE INDEX IF NOT EXISTS episodes_session ON episodes (session, id);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5 (text, content = 'episodes', content_rowid = 'id');
CREATE TRIGGER IF NOT EXISTS episodes_fts_insert AFTER INSERT ON episodes BEGIN
	INSERT INTO episodes_fts (rowid, text) VALUES (new.id, new.text);
END;

-- A subject is what a wiki page is about. Its key never changes, so a page keeps its file name across retitles.
CREATE TABLE IF NOT EXISTS subjects (
	id INTEGER PRIMARY KEY,
	project TEXT REFERENCES projects (id),
	key TEXT NOT NULL,
	title TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS subjects_key ON subjects (coalesce(project, ''), key);

CREATE TABLE IF NOT EXISTS claims (
	id INTEGER PRIMARY KEY,
	project TEXT REFERENCES projects (id),
	subject INTEGER NOT NULL REFERENCES subjects (id),
	kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'preference')),
	statement TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('proposed', 'confirmed', 'disputed', 'superseded', 'merged', 'possibly-outdated')),
	-- Who made it, and whether the user said it: the consolidation dream never lets an observed claim replace what the
	-- user said.
	origin TEXT NOT NULL DEFAULT 'dream' CHECK (origin IN ('user', 'agent', 'dream')),
	source TEXT NOT NULL DEFAULT 'observed' CHECK (source IN ('user', 'observed')),
	session TEXT,
	superseded_by INTEGER REFERENCES claims (id),
	-- A claim saying what an older one says (same) or saying it better (refines) is merged into it, never rewritten.
	merged_into INTEGER REFERENCES claims (id),
	merge_kind TEXT CHECK (merge_kind IN ('same', 'refines')),
	consolidated_at INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	checked_at INTEGER
);
CREATE INDEX IF NOT EXISTS claims_unconsolidated ON claims (consolidated_at, created_at, id);
CREATE INDEX IF NOT EXISTS claims_merged_into ON claims (merged_into);

-- The files a claim is about, with the commit HEAD was at when it was saved (empty outside git): a dream asks git
-- whether the code the claim names changed since. changed_by is the first commit it found, null while none.
CREATE TABLE IF NOT EXISTS anchors (
	claim INTEGER NOT NULL REFERENCES claims (id),
	path TEXT NOT NULL,
	"commit" TEXT NOT NULL,
	changed_by TEXT,
	PRIMARY KEY (claim, path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5 (statement, content = 'claims', content_rowid = 'id');
CREATE TRIGGER IF NOT EXISTS claims_fts_insert AFTER INSERT ON claims BEGIN
	INSERT INTO claims_fts (rowid, statement) VALUES (new.id, new.statement);
END;
CREATE TRIGGER IF NOT EXISTS claims_fts_update AFTER UPDATE OF statement ON claims BEGIN
	INSERT INTO claims_fts (claims_fts, rowid, statement) VALUES ('delete', old.id, old.statement);
	INSERT INTO claims_fts (rowid, statement) VALUES (new.id, new.statement);
END;

-- Every version a claim had: valid_* is when it held in the world, recorded_at and retracted_at when memory took it
-- in and let it go. The dream and prompt version that wrote it find a bad prompt's output later.
CREATE TABLE IF NOT EXISTS claim_versions (
	id INTEGER PRIMARY KEY,
	claim INTEGER NOT NULL REFERENCES claims (id),
	statement TEXT NOT NULL,
	status TEXT NOT NULL,
	valid_from INTEGER,
	valid_to INTEGER,
	recorded_at INTEGER NOT NULL,
	retracted_at INTEGER,
	dream INTEGER REFERENCES dreams (id),
	prompt_version TEXT NOT NULL
);

-- A quote a save could not find in the session has no episode: it is kept, marked missing, for a dream to judge.
CREATE TABLE IF NOT EXISTS evidence (
	id INTEGER PRIMARY KEY,
	version INTEGER NOT NULL REFERENCES claim_versions (id),
	episode INTEGER REFERENCES episodes (id),
	quote TEXT NOT NULL,
	polarity TEXT NOT NULL CHECK (polarity IN ('supports', 'contradicts', 'mentions'))
);

CREATE TABLE IF NOT EXISTS conflicts (
	id INTEGER PRIMARY KEY,
	claim INTEGER NOT NULL REFERENCES claims (id),
	other INTEGER NOT NULL REFERENCES claims (id),
	reason TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
	created_at INTEGER NOT NULL,
	resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS links (
	from_claim INTEGER NOT NULL REFERENCES claims (id),
	to_claim INTEGER NOT NULL REFERENCES claims (id),
	relation TEXT NOT NULL,
	PRIMARY KEY (from_claim, to_claim, relation)
);

-- One dream: the lifecycle of Anthropic's Dreams API (pending, running, then completed, failed or canceled). Its
-- changes wait in staged until it completes, and are applied then in one transaction.
CREATE TABLE IF NOT EXISTS dreams (
	id INTEGER PRIMARY KEY,
	status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'canceled')),
	-- consolidate: relate saved claims to older ones; sweep: read transcripts with the analyzer and the organizer.
	kind TEXT NOT NULL DEFAULT 'consolidate' CHECK (kind IN ('consolidate', 'sweep')),
	-- The dreamer a consolidation ran with, as memory.dreamModel names it.
	model TEXT,
	project TEXT NOT NULL,
	cwd TEXT NOT NULL,
	sessions TEXT NOT NULL DEFAULT '[]',
	budget_usd REAL NOT NULL,
	cost_usd REAL NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	staged TEXT,
	report TEXT,
	error TEXT,
	pid INTEGER,
	cancel_requested INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	started_at INTEGER,
	ended_at INTEGER
);

-- Which claims sessions read, to find what nothing uses.
CREATE TABLE IF NOT EXISTS reads (
	claim INTEGER NOT NULL REFERENCES claims (id),
	at INTEGER NOT NULL
);

-- Each wiki page as last written, so a render writes only what changed and deletes what is gone.
CREATE TABLE IF NOT EXISTS wiki_pages (
	root TEXT NOT NULL,
	path TEXT NOT NULL,
	hash TEXT NOT NULL,
	PRIMARY KEY (root, path)
);
`;
