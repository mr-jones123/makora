// One open session: its lock, its Durable harness over `session.sqlite` (or memory, when ephemeral), its root
// conversation, the Python kernels of its conversations, its git writes, and its quiz tool. An ephemeral session removes
// its worktrees when it closes.
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { uuidv7 } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	type EntryDraft,
	Harness,
	InboxDoc,
	MemoryStorage,
	type ModelRef,
	type Report,
	type Storage,
	type Submission,
	type SubmissionId,
	type UserInput,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools, createReadTool } from "@earendil-works/pi-durable/tools";
import { type Agents, createAgents } from "./agents/extension.ts";
import { admitInput, type InputTarget, identityOf } from "./agents/family.ts";
import { wakeMessageWaiter } from "./agents/wait.ts";
import type { SetupPolicy, SetupRequest } from "./agents/worktree.ts";
import { agentRoots, defaultModel, type MakoraApp, worktreeRoots } from "./app.ts";
import { makoraExtension } from "./extension.ts";
import { GitWrites } from "./git/writes.ts";
import { INSTALL } from "./install.ts";
import { KernelManager } from "./kernel/manager.ts";
import { type Brief, sessionBriefs } from "./memory/brief.ts";
import { autoDreamCommand } from "./memory/commands.ts";
import { ingestClosedSession } from "./memory/ingest.ts";
import { sessionPointers } from "./memory/pointers.ts";
import { projectOf } from "./memory/project.ts";
import { RECALL_ENTRY, type RecallData, recallClaims, recallText } from "./memory/recall.ts";
import { memoryPath, openMemory } from "./memory/store.ts";
import { createMemoryTool } from "./memory/tool.ts";
import { renderNotes } from "./notes.ts";
import { openInBrowser } from "./open.ts";
import { PLAYBOOK_ENTRY, type PlaybookData, planModeEntry, playbookEntry } from "./playbook-route.ts";
import { createQuizTool } from "./quiz/publish.ts";
import { CellHost, cellStore } from "./repl/cells.ts";
import { tellEnd } from "./repl/ends.ts";
import { createRepl, type Repl } from "./repl/extension.ts";
import { JOB_RESULT_ENTRY, JobRunner, type JobStore, JobsDoc, jobResultBody } from "./repl/jobs.ts";
import { PlanModeDoc, planDir } from "./repl/plan-mode.ts";
import { answerMessage, createPlanReadyTool, type PlanAnswer, recordAnswer } from "./repl/plan-review.ts";
import type { SnapshotPolicy } from "./repl/python-tool.ts";
import { isUserSteer, UserSteers } from "./repl/steers.ts";
import { applyCleanup, planCleanup, sessionWorktrees } from "./session-delete.ts";
import {
	lockSession,
	removeSession,
	type SessionLock,
	type SessionMeta,
	sessionDatabase,
	sessionDir,
	updateSession,
} from "./sessions.ts";
import { nameSession, titleOf } from "./title.ts";
import { todosTool } from "./todos.ts";
import type { JobResultData } from "./transcript-rows.ts";

/** How a busy root conversation takes user input: into the running turn, or queued behind it. */
export type WhenBusy = "steer" | "followUp";

/**
 * A notice for the user about the session itself: `warning` for restored work and harness failures, `info` for news
 * such as a saved quiz.
 */
export interface SessionNotice {
	readonly at: number;
	readonly level: "info" | "warning";
	readonly message: string;
}

/** An open session; only one process holds a session open at a time. */
export interface MakoraSession {
	readonly harness: Harness;
	readonly root: Conversation;
	/** The session's current meta; an ephemeral session's is never written. */
	readonly meta: SessionMeta;
	/** The Python kernels of the session's conversations. */
	readonly kernels: KernelManager;
	/** The background jobs of the session's conversations. */
	readonly jobs: JobRunner;
	/** The detached cells of the session's conversations. */
	readonly cells: CellHost;
	/** The session's git writes (commits, merges, worktrees, branch deletes), one at a time per repository. */
	readonly git: GitWrites;
	/** Notices so far, oldest first. */
	readonly notices: readonly SessionNotice[];
	/** Call `listener` with each later notice; returns the unsubscribe. */
	onNotice(listener: (notice: SessionNotice) => void): () => void;
	/**
	 * Submit user input (text, or text and images) to `conversation`; the session's first input becomes its title.
	 * Returns the input's submission. A busy root takes it as `whenBusy` (default a follow-up, after the running turn).
	 * A running subagent takes it as a steer. A steer ends the conversation's waits on jobs and children: its cells' and
	 * its `wait_agents`. A finished subagent is woken by the input: it queues
	 * for a running slot, and its anchor submits the input once it has one and records the run, so this returns
	 * undefined. A queued or removed one refuses it.
	 */
	submit(
		conversation: Conversation,
		input: UserInput,
		context: Context,
		whenBusy?: WhenBusy,
	): Promise<Submission | undefined>;
	/**
	 * Send the user's `answer` to the plan review pending on `conversation`: its message, queued after a running turn,
	 * and the review, plan mode and todo list changes it makes, in the commit that admits the message.
	 */
	answerPlan(conversation: Conversation, answer: PlanAnswer, context: Context): Promise<Submission | undefined>;
	/** Switch `conversation`'s model; the root's is recorded in the meta. */
	setModel(conversation: Conversation, model: ModelRef, context: Context): Promise<void>;
	/**
	 * Open a temporary thread beside the session: a fork of the root conversation with its context, offered only the
	 * `read` tool, so work in it cannot change anything. A blank root starts a new conversation instead.
	 */
	openAside(context: Context): Promise<Conversation>;
	/**
	 * Send queued input `id`, which holds `content`, into its conversation's running turn now: withdraw it from the
	 * inbox and submit it again as a steer. `placed` means a boundary already put it into the turn, which cannot be
	 * withdrawn; `gone` means it had settled or was removed.
	 */
	sendQueued(
		conversation: Conversation,
		id: SubmissionId,
		content: UserInput,
		context: Context,
	): Promise<"sent" | "placed" | "gone">;
	/**
	 * Close the harness, stop the kernels, and release the lock. An ephemeral session then removes its worktrees, refs and
	 * the write branches without work, as `makora rm` does for a stored one; a stored one copies its turns into memory.
	 */
	close(): Promise<void>;
}

/** What an open applies on top of the session's stored state. */
export interface OpenOptions {
	readonly model?: ModelRef;
	/**
	 * Ask the user whether a repository's worktree setup command may run; a yes is kept in the settings. Without it (print
	 * mode), a command the settings do not approve is skipped.
	 */
	readonly askSetup?: (request: SetupRequest) => Promise<boolean>;
	/** Open a saved quiz page; default the platform's browser opener. Tests pass their own. */
	readonly openBrowser?: (path: string) => Promise<boolean>;
	/** Called when the session's name changes, as when the model names it after the first turn. */
	readonly onTitle?: () => void;
	/**
	 * A user can review a plan the model hands over with `plan_ready` (the TUI). Without it (print mode), `plan_ready`
	 * records nothing and says so.
	 */
	readonly reviewsPlans?: boolean;
}

/** Where a session's state lives. */
type SessionStore =
	| { readonly kind: "persistent"; readonly sessionsDir: string }
	/** Durable's `MemoryStorage`: no session directory, no meta, no snapshots. */
	| { readonly kind: "ephemeral" };

// How often a session writes its meta while the user types: rarely enough to keep a turn off the disk, often enough
// that the session list, `--continue` and memory follow the session last used.
const INPUT_STAMP_MS = 60_000;

/**
 * Open the session `meta` for writing: take its lock, open its harness, make sure the root conversation exists with
 * the default model, apply `model` when given, and resume work an earlier process left unfinished.
 */
export function openSession(
	app: MakoraApp,
	meta: SessionMeta,
	options: OpenOptions,
	context: Context,
): Promise<MakoraSession> {
	return open(app, meta, { kind: "persistent", sessionsDir: app.paths.sessions }, options, context);
}

/** Open a new session for `cwd` that lives in memory only and leaves nothing on disk but what its tools write. */
export function openEphemeralSession(
	app: MakoraApp,
	cwd: string,
	options: OpenOptions,
	context: Context,
): Promise<MakoraSession> {
	const now = Date.now();
	return open(app, { id: uuidv7(now), cwd, createdAt: now, updatedAt: now }, { kind: "ephemeral" }, options, context);
}

async function open(
	app: MakoraApp,
	meta: SessionMeta,
	store: SessionStore,
	options: OpenOptions,
	context: Context,
): Promise<MakoraSession> {
	const lock: SessionLock | undefined =
		store.kind === "persistent" ? lockSession(store.sessionsDir, meta.id) : undefined;
	const notices: SessionNotice[] = [];
	const listeners = new Set<(notice: SessionNotice) => void>();
	const announce = (level: SessionNotice["level"], message: string): void => {
		const notice = { at: Date.now(), level, message };
		notices.push(notice);
		for (const listener of listeners) listener(notice);
	};
	const notify = (message: string): void => announce("warning", message);
	for (const warning of app.settings.warnings) notify(warning);
	const sessionsDir = store.kind === "persistent" ? store.sessionsDir : undefined;
	const dir = sessionsDir === undefined ? undefined : sessionDir(sessionsDir, meta.id);
	const gitWrites = new GitWrites();
	// Before the try, so a failed open stops what its jobs started.
	const jobs = new JobRunner(notify);
	const cells = new CellHost(notify);
	const steers = new UserSteers();
	const briefs = sessionBriefs(app.paths.home);
	let kernels: KernelManager;
	let repl: Repl;
	let agents: Agents;
	let harness: Harness;
	try {
		// Under the lock, so the kernels it kills can only be ones a crashed holder left.
		kernels = new KernelManager(app.paths.home, dir === undefined ? undefined : join(dir, "kernels"));
		repl = createRepl({
			kernels,
			snapshots: snapshotPolicy(app, meta, dir),
			defaultCwd: meta.cwd,
			sessionId: meta.id,
			home: app.paths.home,
			images: app.images,
			jobs,
			steers,
			pointers: sessionPointers(app.paths.home, () => app.settings.memory.recall),
			cells,
			detachAfterSeconds: () => app.settings.detachAfterSeconds,
			lokiEnabled: () => app.settings.loki.enabled,
			models: app.models,
		});
		const registry = createRegistry();
		registry.install(createCodingTools({ images: app.images }));
		registry.install(
			makoraExtension(
				app.paths,
				meta.id,
				() => app.settings.pstack,
				() => app.settings.skills.proactive,
				async (cwd) => (await briefs(cwd))?.text,
				() => renderNotes(app.settings.notes, app.settings.memory.folder, INSTALL.skills),
				async (conversationId, context) => {
					if ((await harness.snapshot(PlanModeDoc, conversationId, context))?.on !== true) return false;
					// The cell's guard lets a write into the plans folder; the first one needs the folder to exist.
					mkdirSync(planDir(app.paths.home, meta.id), { recursive: true });
					return true;
				},
			),
		);
		registry.install(repl.extension);
		agents = createAgents({
			kernels,
			jobs,
			git: gitWrites,
			sessionId: meta.id,
			defaultCwd: meta.cwd,
			roots: () => agentRoots(app),
			maxRunning: () => app.settings.maxRunningAgents,
			setup: setupPolicy(app, options),
			settingsFile: app.paths.settings,
			pstack: () => app.settings.pstack,
			notify,
		});
		registry.install(agents.extension);
		const quiz = createQuizTool({
			quizzes: app.paths.quizzes,
			defaultCwd: meta.cwd,
			open: options.openBrowser ?? openInBrowser,
			inform: (message) => announce("info", message),
		});
		registry.install(defineExtension({ name: "makora-quiz", tools: [quiz] }));
		const memory = createMemoryTool({
			home: app.paths.home,
			defaultCwd: meta.cwd,
			embed: () => app.settings.memory.embed,
			session: () => (store.kind === "persistent" ? { sessionsDir: store.sessionsDir, meta: current } : undefined),
		});
		registry.install(defineExtension({ name: "makora-memory", tools: [memory] }));
		registry.install(defineExtension({ name: "makora-todos", tools: [todosTool] }));
		const planReady = createPlanReadyTool({
			dir: planDir(app.paths.home, meta.id),
			reviewer: options.reviewsPlans === true,
		});
		registry.install(defineExtension({ name: "makora-plan-review", tools: [planReady] }));
		const storage: Storage =
			store.kind === "persistent"
				? await openNodeSqliteStorage(sessionDatabase(store.sessionsDir, meta.id))
				: new MemoryStorage();
		harness = await Harness.open(
			storage,
			{
				models: app.models,
				registry,
				settings: app.settings.harness,
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? meta.cwd }),
				identity: {
					attribution: { name: "makora", url: "https://github.com/mr-jones123/makora", categories: ["cli-agent"] },
				},
				onReport: (report) => notify(describeReport(report)),
			},
			context,
		);
	} catch (error) {
		lock?.release();
		throw error;
	}
	const update = (
		current: SessionMeta,
		change: Partial<Pick<SessionMeta, "title" | "titleSource" | "lastInputAt" | "model">>,
	): SessionMeta =>
		sessionsDir === undefined
			? { ...current, ...change, updatedAt: Date.now() }
			: updateSession(sessionsDir, current, change);
	let root: Conversation;
	let current = meta;
	try {
		const initial = await defaultModel(app);
		root = await harness.root(context, {
			agent: {
				cwd: meta.cwd,
				modelTools: [repl.python, agents.waitAgents],
				...(initial === undefined ? {} : { model: initial }),
				...(app.settings.thinkingLevel === undefined ? {} : { thinkingLevel: app.settings.thinkingLevel }),
			},
		});
		// Sessions from before the REPL offered the coding tools, and those from before subagents `python` alone; the
		// model now gets `python` and `wait_agents`.
		const offered = (await root.agent(context)).tools.map((tool) => tool.name);
		if (offered.join() !== [repl.python.name, agents.waitAgents.name].join()) {
			await root.configure({ modelTools: [repl.python, agents.waitAgents] }, context);
		}
		if (options.model !== undefined) await root.configure({ model: options.model }, context);
		const unfinished = (await harness.inspect(context)).tasks.filter(
			(task) => task.record.conversationId === root.id,
		);
		if (unfinished.length > 0) notify(`Restored the session; resuming ${unfinished.length} unfinished task(s).`);
		// Before the tasks resume: a resumed cell may leave a job running at once, and its record must be kept.
		jobs.attach(jobStore(harness, notify));
		cells.attach(cellStore(harness, notify), harness);
		harness.resume();
		await jobs.reportLost();
		await cells.reportLost();

		const model = (await root.agent(context)).model;
		if (model !== undefined) current = update(current, { model: `${model.provider}/${model.modelId}` });
		// A meta written before sessions recorded their input: an entry means the user wrote in it, so it has input.
		if (current.lastInputAt === undefined) {
			const written = await root.entries({}, 1, undefined, context);
			if (written.items.length > 0) current = update(current, { lastInputAt: current.updatedAt });
		}
	} catch (error) {
		// The open failure is the error to report; a failing close must not replace it.
		await jobs.close();
		await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		await kernels.close();
		lock?.release();
		throw error;
	}

	/**
	 * Name the session with the model from its first message: one call per session, and one that fails or answers
	 * with nothing that names it leaves the first line the first input already gave the session.
	 */
	let naming: Promise<void> | undefined;
	const nameLater = (first: string): void => {
		if (naming !== undefined || current.titleSource === "model") return;
		naming = (async () => {
			const ref = app.settings.titleModel ?? (await root.agent(BACKGROUND_CONTEXT)).model;
			if (ref === undefined) return;
			const model = app.models.getModel(ref.provider, ref.modelId);
			if (model === undefined) return;
			const named = await nameSession(app.models, model, first, basename(meta.cwd), undefined);
			if (named === undefined) return;
			current = update(current, { title: named, titleSource: "model" });
			options.onTitle?.();
		})()
			.catch(() => {
				// A name is worth neither a failed turn nor a crash.
			})
			.finally(() => {
				naming = undefined;
			});
	};

	/** When the meta last recorded input; the first input is written at once, later ones at most this often. */
	let stampedAt = 0;
	const stampInput = (now: number): void => {
		if (now - stampedAt < INPUT_STAMP_MS) return;
		stampedAt = now;
		current = update(current, { lastInputAt: now });
	};

	/**
	 * The playbook that opens the run of `text`: in plan mode the plan skill, whose plan is the only write allowed. An
	 * approved plan's message routes by its words: the commit admitting it turns plan mode off.
	 */
	const openingPlaybook = async (
		conversation: Conversation,
		text: string,
		answer: PlanAnswer | undefined,
		context: Context,
	): Promise<EntryDraft | undefined> => {
		const shown = await shownPlaybooks(conversation, context);
		return answer?.kind !== "approve" && (await harness.snapshot(PlanModeDoc, conversation.id, context))?.on === true
			? planModeEntry(INSTALL.skills, shown, Date.now())
			: playbookEntry(text, INSTALL.skills, shown, Date.now());
	};

	/**
	 * Submit user input to `conversation`, with the first input naming the session; the body of `submit`, which
	 * `sendQueued` and `answerPlan` also use. `answer` is recorded in the commit that admits the input.
	 */
	const submitInput = async (
		conversation: Conversation,
		input: UserInput,
		submitContext: Context,
		whenBusy: WhenBusy = "followUp",
		answer?: PlanAnswer,
	): Promise<Submission | undefined> => {
		const self = await identityOf(harness, conversation.id, submitContext);
		const text =
			typeof input === "string"
				? input
				: input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (self === undefined) {
			const recall = app.settings.memory.recall
				? await recallEntry(app, briefs, conversation, text, submitContext).catch((error: unknown) => {
						notify(`Memory recall failed: ${error instanceof Error ? error.message : String(error)}`);
						return undefined;
					})
				: undefined;
			const playbook = app.settings.skills.playbooks
				? await openingPlaybook(conversation, text, answer, submitContext)
				: undefined;
			// A commit admits one submission. Guidance goes first, so a crash between two can strand guidance, never a message.
			if (playbook !== undefined) await conversation.submit({ type: "write", entry: playbook }, submitContext);
			if (recall !== undefined) await conversation.submit({ type: "write", entry: recall }, submitContext);
		}
		const submission = await admitUserInput(
			harness,
			steers,
			{ handle: conversation, self },
			input,
			whenBusy,
			submitContext,
			answer,
		);
		const line = current.lastInputAt === undefined ? titleOf(text) : undefined;
		if (line !== undefined && current.title === undefined)
			current = update(current, { title: line, titleSource: "first-line" });
		// The first input names the session at once, and the model names it from that same input. Asking again from
		// a later message names work already done. An ephemeral session is never listed, so it costs no model call.
		if (line !== undefined && conversation.id === root.id && sessionsDir !== undefined) nameLater(text);
		stampInput(Date.now());
		return submission;
	};

	return {
		harness,
		root,
		get meta() {
			return current;
		},
		kernels,
		jobs,
		cells,
		git: gitWrites,
		notices,
		onNotice(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		submit: submitInput,
		answerPlan: (conversation, answer, answerContext) =>
			submitInput(conversation, answerMessage(answer), answerContext, "followUp", answer),
		async openAside(openContext) {
			// Read only: the aside is where a note is worked out, so it may look at files and change nothing.
			const read = createReadTool({ images: app.images });
			const newest = (await root.entries({}, 1, undefined, openContext)).items[0];
			if (newest !== undefined) {
				return root.fork(
					newest.id,
					{ ownership: { kind: "ownerless" }, agent: { modelTools: [read] } },
					openContext,
				);
			}
			const agent = await root.agent(openContext);
			return harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						cwd: meta.cwd,
						modelTools: [read],
						...(agent.model === undefined ? {} : { model: agent.model }),
					},
				},
				openContext,
			);
		},
		async sendQueued(conversation, id, content, sendContext) {
			const outcome = await harness.abortSubmission(id, sendContext, conversation.id);
			if (outcome === "already_placed") return "placed";
			if (outcome !== "aborted") return "gone";
			// A fresh submission, so the queued one's request ID cannot answer for it; its content is what was queued.
			await submitInput(conversation, content, sendContext, "steer");
			return "sent";
		},
		async setModel(conversation, next, modelContext) {
			await conversation.configure({ model: next }, modelContext);
			if (conversation.id === root.id) current = update(current, { model: `${next.provider}/${next.modelId}` });
		},
		async close() {
			// A name still on its way is written before the process can go; it never waits on a cell or a provider.
			const inFlight = naming;
			if (inFlight !== undefined) await inFlight.catch(() => {});
			// A launch that wrote nothing leaves no work, so it is removed as if it had never opened. The entries are what
			// decide, read before the storage closes: a record can outlive an input the meta did not see. A plan-mode
			// toggle before any turn is work the user did, so it keeps the session too.
			let unwritten = false;
			if (sessionsDir !== undefined && current.lastInputAt === undefined) {
				try {
					unwritten =
						(await root.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items.length === 0 &&
						(await harness.snapshot(PlanModeDoc, root.id, BACKGROUND_CONTEXT)) === undefined;
				} catch {
					// Cleanup must not keep the harness from closing; a directory left behind is hidden and never listed.
				}
			}
			// An ephemeral session leaves nothing behind but a write branch with work; its records are read before its
			// storage goes with the harness.
			const worktrees =
				store.kind === "ephemeral" ? await sessionWorktrees(harness, meta.cwd, BACKGROUND_CONTEXT) : undefined;
			try {
				cells.close();
				await jobs.close();
				await harness.close(BACKGROUND_CONTEXT);
			} finally {
				await kernels.close();
				lock?.release();
			}
			if (worktrees !== undefined) {
				await applyCleanup(await planCleanup(worktrees, meta.cwd, meta.id, worktreeRoots(app)), gitWrites);
			}
			// The session's turns go into memory now, so the quotes of what it saved resolve after `makora rm`, and with
			// memory.autoDream on a consolidation starts for what it saved. A failure costs only that; the next save or
			// close copies what is missing, and the next close or /dream consolidates.
			if (store.kind === "persistent") {
				await ingestClosedSession(app.paths.home, store.sessionsDir, current).catch(() => {});
				await autoDreamCommand(app, meta.cwd).catch(() => {});
			}
			if (unwritten && sessionsDir !== undefined) removeSession(sessionsDir, current.id);
		},
	};
}

/**
 * Admit the user's `input` into `target` and return its submission; undefined for a finished subagent it wakes. A
 * subagent's input is admitted through its anchor, so the run it starts is watched and recorded. An input queued as a
 * steer ends the conversation's waits: its cells' host waits through `steers`, and its parked `wait_agents`. A plan
 * review `answer` is recorded in the admission's commit.
 */
async function admitUserInput(
	harness: Harness,
	steers: UserSteers,
	target: InputTarget,
	input: UserInput,
	whenBusy: WhenBusy,
	context: Context,
	answer?: PlanAnswer,
): Promise<Submission | undefined> {
	const conversationId = target.handle.id;
	const admitted = await harness.commit(async (tx) => {
		if (answer !== undefined) await recordAnswer(tx, conversationId, answer);
		const request = { content: input, requestId: `user-input:${uuidv7()}`, from: "user" } as const;
		const id = await admitInput(tx, target, request, whenBusy);
		const items = id === undefined ? [] : (await tx.doc(InboxDoc, conversationId)).items;
		return { id, steer: items.some((item) => item.id === id && isUserSteer(item)) };
	}, context);
	if (admitted.steer) {
		steers.arrived(conversationId);
		// The wake cannot share the admission's commit: an admission and a signal each read the tables before they write,
		// and a commit reads none after its first write. A wait that parks after the admission sees the input in the
		// inbox; a crash before the wake leaves a parked wait to its children.
		await harness.commit((tx) => wakeMessageWaiter(tx, conversationId, target.self, { kind: "steer" }), context);
	}
	if (admitted.id === undefined) return undefined;
	const submission = await harness.submission(admitted.id, context);
	if (submission === undefined) throw new Error("The input was not admitted");
	return submission;
}

/**
 * The session's job records, in its `makora.jobs` document. A job that ended with no cell waiting reaches its
 * conversation in the commit that records it: the root's as a follow-up, a subagent's through its anchor, as a message
 * from its parent would. The record comes masked, like cell output.
 */
function jobStore(harness: Harness, notify: (message: string) => void): JobStore {
	return {
		save: (record) =>
			harness.commit(async (tx) => {
				(await tx.doc(JobsDoc)).jobs[record.id] = record;
			}, BACKGROUND_CONTEXT),
		async tell(record, text) {
			const conversation = await harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
			if (conversation === undefined) throw new Error(`its conversation ${record.conversationId} is gone`);
			const data: JobResultData = {
				id: record.id,
				command: record.command,
				status: record.state.kind,
				text,
				...(record.state.kind === "done" ? { exitCode: record.state.result.exitCode } : {}),
				output: jobResultBody(record),
			};
			const input = { content: text, entry: { kind: JOB_RESULT_ENTRY, data }, requestId: `job-result:${record.id}` };
			await tellEnd(
				harness,
				conversation,
				input,
				async (tx) => {
					(await tx.doc(JobsDoc)).jobs[record.id] = record;
				},
				notify,
			);
		},
		running: async () =>
			Object.values((await harness.snapshot(JobsDoc, BACKGROUND_CONTEXT))?.jobs ?? {}).filter(
				(record) => record.state.kind === "running",
			),
	};
}

/** The playbooks `conversation` was shown since its last compaction: one is shown once per context. */
async function shownPlaybooks(conversation: Conversation, context: Context): Promise<Set<string>> {
	const shown = new Set<string>();
	const page = await conversation.entries({ order: "descending" }, 500, undefined, context);
	for (const entry of page.items) {
		if (entry.kind === "pi.compaction") break;
		if (entry.kind === PLAYBOOK_ENTRY) shown.add((entry.data as PlaybookData).playbook);
	}
	return shown;
}

/**
 * The recall entry for the user's `text` in `conversation`: the claims of earlier sessions that bear on it and are not
 * in the session's brief. Undefined without a memory store or when nothing is close enough.
 */
async function recallEntry(
	app: MakoraApp,
	briefs: (cwd: string) => Promise<Brief | undefined>,
	conversation: Conversation,
	text: string,
	context: Context,
): Promise<EntryDraft | undefined> {
	const file = memoryPath(app.paths.home);
	if (text.trim() === "" || !existsSync(file)) return undefined;
	const cwd = (await conversation.agent(context)).cwd;
	if (cwd === undefined) return undefined;
	const exclude = new Set((await briefs(cwd))?.ids ?? []);
	const project = await projectOf(cwd);
	const store = openMemory(file);
	try {
		const now = Date.now();
		const claims = await recallClaims(store, project, text, { exclude, embed: app.settings.memory.embed, now });
		if (claims.length === 0) return undefined;
		const shown = recallText(claims);
		const data: RecallData = { claims: claims.map((claim) => claim.id), text: shown };
		return { kind: RECALL_ENTRY, model: [{ role: "user", content: shown, timestamp: now }], data };
	} finally {
		store.close();
	}
}

function setupPolicy(app: MakoraApp, options: OpenOptions): SetupPolicy {
	return {
		async approve(request) {
			const approval = { repository: request.repository, sha256: request.sha256 };
			if (app.settings.setupApproved(approval)) return true;
			if (options.askSetup === undefined || !(await options.askSetup(request))) return false;
			app.settings.approveSetup(approval);
			return true;
		},
		approved: (request) => app.settings.setupApproved({ repository: request.repository, sha256: request.sha256 }),
		timeoutMinutes: () => app.settings.setupTimeoutMinutes,
	};
}

function snapshotPolicy(app: MakoraApp, meta: SessionMeta, dir: string | undefined): SnapshotPolicy {
	if (dir === undefined) return { kind: "off" };
	return {
		kind: "session",
		sessionId: meta.id,
		blobDir: join(dir, "blobs"),
		enabled: () => app.settings.snapshots,
	};
}

function describeReport(report: Report): string {
	const error = report.error instanceof Error ? report.error.message : String(report.error);
	switch (report.kind) {
		case "task_interrupted":
			return `A ${report.task.kind} task was cut off by restarts ${report.restarts} time(s) and ended: ${error}`;
		case "task_faulted":
			return `A ${report.task.kind} task failed: ${error}`;
		case "storage_failed":
			return `Session storage failed: ${error}`;
		default:
			return `${report.kind}: ${error}`;
	}
}
