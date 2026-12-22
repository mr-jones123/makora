// The TUI's live model of one conversation of the open session: its transcript and live state, the task graph, and
// the derived numbers the bars show. Watches Durable and tells the TUI when anything changed.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Conversation,
	ConversationTranscript,
	type ConversationView,
	type ConversationWatch,
	type EntryId,
	type InboxState,
	type LiveState,
	type ModelRef,
	type SubmissionId,
	type TaskGraph,
	type TaskGraphWatch,
	type TranscriptItem,
	type UsageState,
	type UserInput,
} from "@earendil-works/pi-durable";
import { AgentsDoc } from "../agents/docs.ts";
import { identityOf } from "../agents/family.ts";
import type { AgentRecord } from "../agents/types.ts";
import { type ForkRecord, readFork } from "../fork.ts";
import type { KernelStatus } from "../kernel/manager.ts";
import type { CellRecord } from "../repl/cells.ts";
import type { JobRecord } from "../repl/jobs.ts";
import { PlanModeDoc } from "../repl/plan-mode.ts";
import { type PlanReview, PlanReviewDoc } from "../repl/plan-review.ts";
import type { MakoraSession } from "../session.ts";
import { type Todo, TodosDoc } from "../todos.ts";
import { resultRow, type TranscriptRow, transcriptRows } from "../transcript-rows.ts";
import { totalCost } from "../usage.ts";

/** A message the TUI itself adds to the transcript: command output, login steps, errors. */
export interface LocalRow {
	readonly kind: "info" | "notice";
	readonly key: string;
	readonly message: string;
}

/** User input Durable holds in `pi.inbox` until the running turn reaches a boundary. */
export interface QueuedRow {
	readonly kind: "queued";
	readonly key: string;
	/** The queued submission, which `sendQueued` withdraws to send it now. */
	readonly id: SubmissionId;
	readonly mode: "steer" | "followUp";
	readonly text: string;
	/** The input as it was queued, images included, so sending it now does not lose them. */
	readonly content: UserInput;
}

/** A row the transcript view draws. */
export type FeedRow = TranscriptRow | LocalRow | QueuedRow;

/**
 * `rows` with a running tool call's row last. A cell that is still running holds the turn, so what arrives while it
 * runs, a child's message or its result, reads above the spinner instead of under it.
 */
export function holdRunningTools(rows: readonly FeedRow[]): FeedRow[] {
	const running = rows.filter((row) => row.kind === "tool" && row.cell.status.kind === "running");
	if (running.length === 0) return [...rows];
	return [...rows.filter((row) => !running.includes(row)), ...running];
}

/** Everything the main screen shows of the session, as of the last change. */
export interface FeedState {
	readonly rows: readonly FeedRow[];
	/** Entries exist before the first loaded one. */
	readonly hasEarlier: boolean;
	readonly live: LiveState | undefined;
	readonly busy: boolean;
	readonly model: ModelRef | undefined;
	readonly thinkingLevel: ModelThinkingLevel | undefined;
	readonly cwd: string;
	/** Session cost in USD, every conversation summed. */
	readonly costUsd: number;
	/** Conversations with work running, and parked tool calls. */
	readonly running: number;
	readonly waiting: number;
	/** Tokens of the newest request's context, from its usage. */
	readonly contextTokens: number | undefined;
	readonly graph: TaskGraph;
	/** The conversation's Python kernel, for the dock. */
	readonly kernel: KernelStatus;
	/** The conversation's background jobs still running, for the jobs panel and the dock. */
	readonly jobs: readonly JobRecord[];
	/** The conversation's detached cells still running, listed with the jobs. */
	readonly cells: readonly CellRecord[];
	/** Something on screen moves: a run, a running tool call or a running job. */
	readonly animating: boolean;
	/** The conversation's plan mode is on: its cells may write only the plan. */
	readonly planMode: boolean;
	/** The conversation's todo list, oldest item first. */
	readonly todos: readonly Todo[];
	/** What the work is for: the todo panel's title, empty when unset. */
	readonly todosIntent: string;
	/** The review of the plan the conversation's model handed over last; `pending` while the user has not answered. */
	readonly planReview: PlanReview;
}

/** The documents a cell commits from inside its tool call, which the feed polls: the todo list and the plan review. */
interface PolledDocs {
	readonly todos: readonly Todo[];
	readonly todosIntent: string;
	readonly planReview: PlanReview;
}

const NO_REVIEW: PlanReview = { kind: "none" };

const EMPTY_GRAPH: TaskGraph = { tasks: {} };

/** Watches one conversation of a session for the TUI. */
export class SessionFeed {
	readonly session: MakoraSession;
	readonly conversation: Conversation;
	readonly #transcript: ConversationTranscript;
	readonly #listeners = new Set<() => void>();
	/** Local rows by the newest entry when each was added; `undefined` for rows added before any entry. */
	readonly #local = new Map<EntryId | undefined, LocalRow[]>();
	#view: ConversationView | undefined;
	#entries: ConversationView["entries"] = [];
	#hasEarlier = false;
	#graph: TaskGraph = EMPTY_GRAPH;
	#usage: UsageState | undefined;
	#agent: { model?: ModelRef; thinkingLevel?: ModelThinkingLevel; cwd?: string } = {};
	#planMode = false;
	#polled: PolledDocs = { todos: [], todosIntent: "", planReview: NO_REVIEW };
	#watch: ConversationWatch | undefined;
	#graphWatch: TaskGraphWatch | undefined;
	#derivedPending = false;
	#derivedTimer: NodeJS.Timeout | undefined;
	#stopped = false;
	#localCounter = 0;
	#state: FeedState | undefined;
	#fork: ForkRecord | undefined;
	#record: AgentRecord | undefined;
	readonly #unsubscribeKernels: () => void;
	readonly #unsubscribeJobs: () => void;

	constructor(session: MakoraSession, conversation: Conversation) {
		this.session = session;
		this.conversation = conversation;
		this.#transcript = new ConversationTranscript((query, limit, context) =>
			conversation.entries(query, limit, undefined, context),
		);
		this.#unsubscribeKernels = session.kernels.onChange(() => this.#changed());
		const unsubscribeJobs = session.jobs.onChange(() => this.#changed());
		const unsubscribeCells = session.cells.onChange(() => this.#changed());
		this.#unsubscribeJobs = () => {
			unsubscribeJobs();
			unsubscribeCells();
		};
	}

	/** The conversation's fork record, read at `start()`; undefined for a conversation that is not a fork. */
	get fork(): ForkRecord | undefined {
		return this.#fork;
	}

	/**
	 * The conversation's subagent record, read at `start()`; undefined for a conversation no parent spawned. Its name,
	 * mode and worktree never change; its state is as of the read.
	 */
	get agent(): AgentRecord | undefined {
		return this.#record;
	}

	/** Whether the conversation's plan mode is on, as its document holds it now. */
	async planMode(): Promise<boolean> {
		return (await this.session.harness.snapshot(PlanModeDoc, this.conversation.id, BACKGROUND_CONTEXT))?.on === true;
	}

	/**
	 * Read the todo list and the plan review again, telling listeners only when they changed. Polled: a cell's `todos`
	 * and `plan_ready` calls commit their documents from inside a running tool call, which the conversation's watch need
	 * not show until the cell ends.
	 */
	refreshDocs(): void {
		void this.#readPolled().then(
			(polled) => {
				if (JSON.stringify(polled) === JSON.stringify(this.#polled)) return;
				this.#polled = polled;
				this.#changed();
			},
			// After `stop()` the session is closing and its reads fail by design; before it, the user should know.
			(error: unknown) => {
				if (!this.#stopped)
					this.addLocal(
						"notice",
						`Could not read the todo list: ${error instanceof Error ? error.message : String(error)}`,
					);
			},
		);
	}

	async #readPolled(): Promise<PolledDocs> {
		const { harness } = this.session;
		const [todos, review] = await Promise.all([
			harness.snapshot(TodosDoc, this.conversation.id, BACKGROUND_CONTEXT),
			harness.snapshot(PlanReviewDoc, this.conversation.id, BACKGROUND_CONTEXT),
		]);
		return { todos: todos?.items ?? [], todosIntent: todos?.intent ?? "", planReview: review?.review ?? NO_REVIEW };
	}

	/** Start watching; resolves once the first values are in. */
	async start(): Promise<void> {
		const context = BACKGROUND_CONTEXT;
		const { harness } = this.session;
		this.#fork = await readFork(harness, this.conversation.id, context);
		const self = await identityOf(harness, this.conversation.id, context);
		this.#record =
			self === undefined
				? undefined
				: (await harness.snapshot(AgentsDoc, self.parentConversationId, context))?.agents[self.name];
		this.#watch = await this.conversation.watch(context);
		this.#merge(this.#watch.value);
		this.#watch.start(async (call) => {
			if (call.kind !== "value") return;
			this.#merge(call.value);
			this.#changed();
			this.#refreshDerived();
		});
		this.#graphWatch = await this.session.harness.watchTaskGraph(context);
		this.#graph = this.#graphWatch.value;
		this.#graphWatch.start(async (call) => {
			if (call.kind !== "value") return;
			this.#graph = call.value;
			this.#changed();
		});
		await this.#loadDerived();
	}

	/** Stop watching; a derived read still in flight then ends quietly. */
	async stop(): Promise<void> {
		this.#stopped = true;
		clearTimeout(this.#derivedTimer);
		this.#unsubscribeKernels();
		this.#unsubscribeJobs();
		await Promise.all([this.#watch?.stop(), this.#graphWatch?.stop()]);
	}

	/** Call `listener` after each change; returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Add a TUI message after the current transcript. */
	addLocal(kind: LocalRow["kind"], message: string): void {
		const anchor = this.#entries.at(-1)?.id;
		const rows = this.#local.get(anchor) ?? [];
		rows.push({ kind, key: `local:${this.#localCounter++}`, message });
		this.#local.set(anchor, rows);
		this.#changed();
	}

	/** Load the page of entries before the first loaded one. */
	async loadEarlier(): Promise<void> {
		const view = await this.#transcript.loadEarlier(BACKGROUND_CONTEXT);
		this.#adopt(view.items);
		this.#changed();
	}

	/** Re-read the derived numbers now, after a model or settings change. */
	refresh(): Promise<void> {
		return this.#loadDerived().then(() => this.#changed());
	}

	/** The current state; recomputed after each change. */
	get state(): FeedState {
		this.#state ??= this.#compute();
		return this.#state;
	}

	#merge(view: ConversationView): void {
		this.#view = view;
		this.#adopt(this.#transcript.merge(view).items);
	}

	#adopt(items: readonly TranscriptItem[]): void {
		this.#hasEarlier = items[0]?.kind === "earlier";
		this.#entries = items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
	}

	#changed(): void {
		this.#state = undefined;
		for (const listener of this.#listeners) listener();
	}

	// Usage and the resolved agent are separate reads; at most one is in flight, and a change during it reads again.
	#refreshDerived(): void {
		if (this.#derivedPending || this.#stopped) return;
		this.#derivedPending = true;
		this.#derivedTimer = setTimeout(() => {
			this.#derivedTimer = undefined;
			void this.#loadDerived()
				.then(
					() => this.#changed(),
					// After `stop()` the session is closing and its reads fail by design; before it, the user should know.
					(error: unknown) => {
						if (!this.#stopped)
							this.addLocal(
								"notice",
								`Could not refresh usage: ${error instanceof Error ? error.message : String(error)}`,
							);
					},
				)
				.finally(() => {
					this.#derivedPending = false;
				});
		}, 250);
	}

	async #loadDerived(): Promise<void> {
		const context = BACKGROUND_CONTEXT;
		// Plan mode is read with the other derived values rather than watched: its document may not exist yet, and a watch
		// attaches only to one that does. `/plan` refreshes the feed after it writes the document.
		const [usage, agent, planMode, polled] = await Promise.all([
			this.session.harness.usage(context),
			this.conversation.agent(context),
			this.planMode(),
			this.#readPolled(),
		]);
		this.#usage = usage;
		this.#planMode = planMode;
		this.#polled = polled;
		this.#agent = {
			...(agent.model === undefined ? {} : { model: agent.model }),
			thinkingLevel: agent.thinkingLevel,
			...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
		};
	}

	#compute(): FeedState {
		const live = this.#view?.docs["pi.live"] as LiveState | undefined;
		const inbox = this.#view?.docs["pi.inbox"] as InboxState | undefined;
		const rows: FeedRow[] = holdRunningTools([
			...(this.#local.get(undefined) ?? []),
			...transcriptRows(this.#entries, live, (entry) => this.#local.get(entry.id) ?? []),
			...(inbox?.items ?? []).flatMap((item): FeedRow[] => {
				if (item.mode === "write") return [];
				// A job's or a detached cell's end waits in the inbox as its own entry: shown as its row, not its XML.
				const result = item.entry === undefined ? undefined : resultRow(`queued:${item.id}`, item.entry);
				if (result !== undefined) return [{ ...result, queued: true }];
				return [
					{
						kind: "queued",
						key: `queued:${item.id}`,
						id: item.id,
						mode: item.mode,
						text: inputText(item.content),
						content: item.content,
					},
				];
			}),
		]);
		const tasks = Object.values(this.#graph.tasks);
		const busyConversations = new Set(
			tasks.filter((task) => task.state.status !== "sleeping").map((task) => task.conversationId),
		);
		const parked = tasks.filter(
			(task) => task.kind === "pi.tool" && (task.state.status === "sleeping" || task.state.status === "waiting"),
		);
		const busy = live?.run !== undefined;
		const jobs = this.session.jobs.running(this.conversation.id);
		const cells = this.session.cells.running(this.conversation.id);
		const runningTool = rows.some((row) => row.kind === "tool" && row.cell.status.kind === "running");
		return {
			rows,
			hasEarlier: this.#hasEarlier,
			live,
			busy,
			model: this.#agent.model,
			thinkingLevel: this.#agent.thinkingLevel,
			cwd: this.#agent.cwd ?? this.session.meta.cwd,
			costUsd: totalCost(this.#usage),
			running: busyConversations.size,
			waiting: parked.length,
			contextTokens: this.#contextTokens(),
			graph: this.#graph,
			kernel: this.session.kernels.status(this.conversation.id),
			jobs,
			cells,
			animating: busy || jobs.length > 0 || cells.length > 0 || runningTool,
			planMode: this.#planMode,
			todos: this.#polled.todos,
			todosIntent: this.#polled.todosIntent,
			planReview: this.#polled.planReview,
		};
	}

	#contextTokens(): number | undefined {
		for (let index = this.#entries.length - 1; index >= 0; index--) {
			const message = this.#entries[index]!.model?.[0];
			if (message?.role !== "assistant") continue;
			const { usage } = message as AssistantMessage;
			const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
			if (total > 0) return total;
		}
		return undefined;
	}
}

/** The text parts of a queued input, images left out. */
function inputText(content: UserInput): string {
	return typeof content === "string"
		? content
		: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** The newest answer in `rows`, or undefined when the conversation has not answered yet. */
export function lastAnswer(rows: readonly FeedRow[]): string | undefined {
	for (let index = rows.length - 1; index >= 0; index--) {
		const row = rows[index]!;
		if (row.kind === "assistant" && row.text.trim() !== "") return row.text.trim();
	}
	return undefined;
}
