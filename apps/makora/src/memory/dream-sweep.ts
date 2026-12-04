// A sweep: the dream that reads a project's recent transcripts. One analyzer call per slice of a session proposes notes
// with quotes; one organizer call turns them into operations on memory, which are checked and applied together.
import type { Api, AssistantMessage, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { listSessions, type SessionMeta } from "../sessions.ts";
import type { DreamRun, DreamStatus } from "./dream.ts";
import { applyOps, checkOps, organizerReply } from "./dream-ops.ts";
import {
	ANALYZER_PROMPT,
	type AnalyzerReply,
	analyzerReply,
	ORGANIZER_PROMPT,
	organizerInput,
	PROMPT_VERSION,
	type PromptEpisode,
	replyJson,
	sliceEpisodes,
} from "./dream-prompts.ts";
import { ingestSession } from "./ingest.ts";
import { type Project, projectOf } from "./project.ts";
import { type MemoryStore, selectClaims } from "./store.ts";

/** A dream model: the model and the thinking it runs with. */
export interface DreamModel {
	readonly model: Model<Api>;
	readonly reasoning?: ThinkingLevel;
}

/** What a sweep needs: the registry and its two models. */
export interface SweepWork {
	readonly kind: "sweep";
	readonly models: MutableModels;
	/** Reads one slice of one session: the cheap tier. */
	readonly analyzer: DreamModel;
	/** Writes the operations: the judge tier. */
	readonly organizer: DreamModel;
}

/** Sessions one sweep reads at most, oldest first; the rest wait for the next. */
export const MAX_SESSIONS = 20;

/**
 * Run a sweep: read the due sessions, check the budget, analyze, organize, check, and apply with the dream recorded as
 * completed in the same transaction.
 */
export async function sweepDream(run: DreamRun, work: SweepWork): Promise<DreamStatus> {
	const { store, dream } = run;
	const { id } = dream;
	run.step("finding sessions");
	const sessions = await dueSessions(store, run.deps.sessionsDir, dream.project);
	if (sessions.length === 0) {
		run.finish("completed", { report: "No session has changed since the last dream." });
		return "completed";
	}
	store.db
		.prepare("UPDATE dreams SET sessions = ? WHERE id = ?")
		.run(JSON.stringify(sessions.map((meta) => meta.id)), id);
	const project: Project = { id: dream.project, name: projectName(store, dream.project) };
	const reading = await readSessions(run, sessions, project);
	const claims = selectClaims(
		store.db,
		"c.status != 'superseded' AND (c.project IS NULL OR c.project = ?)",
		dream.project,
	);
	const estimate = estimateCost(reading.slices, claims.length, work);
	if (estimate > dream.budget_usd) {
		const error = `the estimated cost $${estimate.toFixed(2)} is over the budget $${dream.budget_usd.toFixed(2)}`;
		run.finish("failed", { error });
		return "failed";
	}
	const analysis = await analyze(run, work, reading.slices);
	run.step(`organizing ${analysis.notes.length} notes`);
	const answer = await ask(
		run,
		work,
		work.organizer,
		ORGANIZER_PROMPT,
		organizerInput(project.name, claims, analysis.notes),
	);
	const parsed = organizerReply.validate(replyJson(answer));
	if (!parsed.ok) {
		const why = parsed.errors
			.slice(0, 3)
			.map((error) => `${error.path || "/"} ${error.message}`)
			.join("; ");
		run.finish("failed", { error: `the organizer's reply was not the asked JSON: ${why}` });
		return "failed";
	}
	const subjects = store.db
		.prepare("SELECT key FROM subjects WHERE project IS NULL OR project = ?")
		.all(dream.project) as {
		key: string;
	}[];
	const checked = checkOps(parsed.value.ops, {
		project: dream.project,
		episodes: reading.episodes,
		claims: new Set(claims.map((claim) => claim.id)),
		subjects: new Set(subjects.map((row) => row.key)),
	});
	const staged = {
		ops: checked.ops,
		dropped: [...analysis.skipped, ...checked.dropped],
		report: parsed.value.report,
		agentsMd: parsed.value.agentsMd ?? [],
	};
	store.db.prepare("UPDATE dreams SET staged = ? WHERE id = ?").run(JSON.stringify(staged), id);

	run.step(`applying ${checked.ops.length} operations`);
	applyOps(
		store.db,
		checked.ops,
		{ dream: id, project: dream.project, promptVersion: PROMPT_VERSION, now: run.now() },
		(applied) => {
			markRead(store, sessions);
			const report = [
				`Read ${sessions.length} session(s) in ${reading.slices.length} slice(s); ${analysis.notes.length} notes.`,
				`Created ${applied.created}, revised ${applied.revised}, confirmed ${applied.confirmed}, superseded ${applied.superseded}, disputed ${applied.disputed}, linked ${applied.linked}, retitled ${applied.retitled}.`,
				staged.report,
				...listed("Suggested for AGENTS.md:", staged.agentsMd),
				...listed(`Dropped (${staged.dropped.length}):`, staged.dropped),
			];
			run.finish("completed", { report: report.join("\n") });
		},
	);
	return "completed";
}

// Copy each session's turns, then cut the episodes no dream has read yet into the analyzer's slices.
async function readSessions(
	run: DreamRun,
	sessions: readonly SessionMeta[],
	project: Project,
): Promise<{ readonly episodes: Map<number, string>; readonly slices: { session: string; text: string }[] }> {
	const { store } = run;
	const { sessionsDir } = run.deps;
	const episodes = new Map<number, string>();
	const slices: { session: string; text: string }[] = [];
	for (const meta of sessions) {
		run.step(`copying session ${meta.id}`);
		await ingestSession(store, sessionsDir, meta, project);
		const { dreamed_episode: since } = store.db
			.prepare("SELECT dreamed_episode FROM sessions WHERE id = ?")
			.get(meta.id) as {
			dreamed_episode: number;
		};
		const unread = store.db
			.prepare("SELECT id, role, text FROM episodes WHERE session = ? AND id > ? ORDER BY id")
			.all(meta.id, since) as unknown as PromptEpisode[];
		for (const episode of unread) episodes.set(episode.id, episode.text);
		for (const text of sliceEpisodes(unread)) slices.push({ session: meta.id, text });
	}
	return { episodes, slices };
}

// One analyzer call per slice; a slice whose reply is not the asked JSON is skipped and named in the report.
async function analyze(
	run: DreamRun,
	work: SweepWork,
	slices: readonly { session: string; text: string }[],
): Promise<{ readonly notes: AnalyzerReply["notes"]; readonly skipped: string[] }> {
	const notes: AnalyzerReply["notes"] = [];
	const skipped: string[] = [];
	for (const [index, slice] of slices.entries()) {
		run.step(`analyzing slice ${index + 1} of ${slices.length}`);
		const parsed = analyzerReply.validate(
			replyJson(await ask(run, work, work.analyzer, ANALYZER_PROMPT, slice.text)),
		);
		if (parsed.ok) notes.push(...parsed.value.notes);
		else skipped.push(`slice ${index + 1} of session ${slice.session}: the analyzer's reply was not the asked JSON`);
	}
	return { notes, skipped };
}

// A session is read up to its last episode and its current updated_at: the next dream reads only what comes after.
function markRead(store: MemoryStore, sessions: readonly SessionMeta[]): void {
	const mark = store.db.prepare(
		"UPDATE sessions SET dreamed_through = ?, dreamed_episode = coalesce((SELECT max(id) FROM episodes WHERE session = ?), 0) WHERE id = ?",
	);
	for (const meta of sessions) mark.run(meta.updatedAt, meta.id, meta.id);
}

function listed(title: string, lines: readonly string[]): string[] {
	return lines.length === 0 ? [] : [title, ...lines.map((line) => `- ${line}`)];
}

/** Whether a session of `project` changed since the dream that last read it. */
export async function sweepWaiting(store: MemoryStore, sessionsDir: string, project: string): Promise<boolean> {
	return (await dueSessions(store, sessionsDir, project)).length > 0;
}

// A session is due when it belongs to the project and changed since the dream that last read it.
async function dueSessions(store: MemoryStore, sessionsDir: string, project: string): Promise<SessionMeta[]> {
	const byCwd = new Map<string, Promise<Project>>();
	const due: SessionMeta[] = [];
	const metas = listSessions(sessionsDir).sort((a, b) => a.updatedAt - b.updatedAt);
	for (const meta of metas) {
		const read = store.db.prepare("SELECT dreamed_through FROM sessions WHERE id = ?").get(meta.id) as
			| { dreamed_through: number | null }
			| undefined;
		if (read?.dreamed_through != null && read.dreamed_through >= meta.updatedAt) continue;
		if (!byCwd.has(meta.cwd)) byCwd.set(meta.cwd, projectOf(meta.cwd));
		if ((await byCwd.get(meta.cwd)!).id !== project) continue;
		due.push(meta);
		if (due.length === MAX_SESSIONS) break;
	}
	return due;
}

function projectName(store: MemoryStore, project: string): string {
	const row = store.db.prepare("SELECT name FROM projects WHERE id = ?").get(project) as { name: string } | undefined;
	return row?.name ?? project;
}

// The estimate counts four characters a token and a full reply per call: high on purpose, as a ceiling's check.
const OUTPUT_TOKENS_PER_CALL = 4_000;
const ORGANIZER_TOKENS_PER_CLAIM = 80;

function estimateCost(slices: readonly { text: string }[], claims: number, work: SweepWork): number {
	const price = (model: Model<Api>, input: number, output: number) =>
		(input * model.cost.input + output * model.cost.output) / 1_000_000;
	const sliceTokens = slices.reduce((sum, slice) => sum + slice.text.length / 4, 0);
	const analyzer = price(work.analyzer.model, sliceTokens, slices.length * OUTPUT_TOKENS_PER_CALL);
	const organizer = price(
		work.organizer.model,
		claims * ORGANIZER_TOKENS_PER_CLAIM + slices.length * OUTPUT_TOKENS_PER_CALL,
		OUTPUT_TOKENS_PER_CALL * 2,
	);
	return analyzer + organizer;
}

// One model call, counted against the budget; a call that pushes the dream over it fails the dream. An error reply is
// tried once more, since providers fail transiently.
async function ask(run: DreamRun, work: SweepWork, which: DreamModel, system: string, input: string): Promise<string> {
	const now = Date.now();
	let message: AssistantMessage | undefined;
	for (let attempt = 1; attempt <= 2; attempt++) {
		message = await work.models.completeSimple(
			which.model,
			{
				messages: [
					{ role: "system", content: system, timestamp: now },
					{ role: "user", content: [{ type: "text", text: input }], timestamp: now },
				],
			},
			{ cacheRetention: "none", ...(which.reasoning === undefined ? {} : { reasoning: which.reasoning }) },
		);
		run.spend({ cost: message.usage.cost.total, input: message.usage.input, output: message.usage.output });
		if (message.stopReason !== "error") break;
	}
	if (message!.stopReason === "error")
		throw new Error(`${which.model.id} failed: ${message!.errorMessage ?? "error"}`);
	return contentText(message!.content);
}
