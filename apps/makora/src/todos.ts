// A conversation's todo list: items that each say what done looks like, the one being worked on, and the evidence or
// reason each closed with. The list is a document per conversation, which the `todos` tool behind a cell's helper of
// that name reads and changes, one commit per change.
import { type ConversationId, defineDoc, defineTool, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { AgentsDoc } from "./agents/docs.ts";
import { identityOf } from "./agents/family.ts";

/** Where an item stands: `done` carries what shows its "done when" holds, `blocked` why it cannot go on. */
export type TodoStatus =
	| { readonly kind: "open" }
	| { readonly kind: "doing" }
	| { readonly kind: "done"; readonly evidence: string }
	| { readonly kind: "blocked"; readonly reason: string };

/** One item: `t1`, `t2`, ... in the order it was added, what to do, and what shows it is done. */
export type Todo = {
	readonly id: string;
	readonly text: string;
	readonly doneWhen: string;
	readonly status: TodoStatus;
	/** Who is working on it: the session model (`session`) or a subagent's name; set when it is started. */
	readonly by?: string;
};

/** An item to add: what to do and what shows it is done. */
export type TodoSeed = { readonly text: string; readonly doneWhen: string };

/** A change to a todo list, as a cell asks for it. */
export type TodoChange =
	| { readonly kind: "set"; readonly items: readonly TodoSeed[] }
	| { readonly kind: "add"; readonly item: TodoSeed }
	| { readonly kind: "start"; readonly id: string; readonly by?: string }
	| { readonly kind: "done"; readonly id: string; readonly evidence: string }
	| { readonly kind: "block"; readonly id: string; readonly reason: string };

/** How far a list is: items done, and all items. */
export type TodoCounts = { readonly done: number; readonly total: number };

/** A subagent's list as its parent reads it: the counts, and one line per item not done (`unfinishedLines`). */
export type TodoProgress = TodoCounts & { readonly unfinished: string[] };

/** How an item's status is drawn: `○` open, `◐` doing, `●` done, `⊘` blocked. */
export const TODO_MARKS: Readonly<Record<TodoStatus["kind"], string>> = {
	open: "○",
	doing: "◐",
	done: "●",
	blocked: "⊘",
};

/** `makora.todos` on a conversation: what the work is for (`intent`) and its item list, oldest item first. */
export const TodosDoc = defineDoc<{ intent: string; items: Todo[] }>({
	kind: "makora.todos",
	version: 2,
	scope: "conversation",
	history: "latest",
	// A fork goes on with the list as it stands.
	fork: "current",
	initial: () => ({ intent: "", items: [] }),
	// v1 kept only the items, validated by the v1 schema; its list carries no intent.
	migrate: (value) => ({ ...(value as { items: Todo[] }), intent: "" }),
	checkpointWhen: () => true,
});

/**
 * Replace conversation `conversationId`'s todo list with `items`, all open, inside `tx`. The entry point for seeding a
 * list from outside a cell, such as an approved plan's slices.
 */
export async function setTodos(
	tx: Tx,
	conversationId: ConversationId,
	items: readonly TodoSeed[],
): Promise<readonly Todo[]> {
	const doc = await tx.doc(TodosDoc, conversationId);
	doc.items = changeTodos(doc.items, { kind: "set", items });
	return doc.items;
}

/**
 * Set what the work is for (`intent`) on conversation `conversationId`'s todo list, inside `tx`. The entry point for
 * naming a list from outside a cell, such as an approved plan's title.
 */
export async function setTodosIntent(tx: Tx, conversationId: ConversationId, intent: string): Promise<void> {
	const doc = await tx.doc(TodosDoc, conversationId);
	doc.intent = required(intent, "an intent needs text");
}

/**
 * `items` after `change`. Throws, naming the rule, for an item without text or "done when", a `done` without evidence, a
 * `block` without a reason, or an id the list does not have. At most one item is `doing`: starting one moves the item
 * being worked on back to `open`.
 */
export function changeTodos(items: readonly Todo[], change: TodoChange): Todo[] {
	switch (change.kind) {
		case "set":
			return change.items.map((item, index) => openTodo(`t${index + 1}`, item));
		case "add":
			return [...items, openTodo(`t${nextNumber(items)}`, change.item)];
		case "start":
			find(items, change.id);
			return items.map((item) => {
				if (item.id === change.id)
					return { ...item, status: { kind: "doing" }, ...(change.by === undefined ? {} : { by: change.by }) };
				return item.status.kind === "doing" ? { ...item, status: { kind: "open" } } : item;
			});
		case "done":
			return replace(items, change.id, { kind: "done", evidence: required(change.evidence, "done needs evidence") });
		case "block":
			return replace(items, change.id, { kind: "blocked", reason: required(change.reason, "block needs a reason") });
	}
}

/** How many of `items` are done, of all of them. */
export function todoCounts(items: readonly Todo[]): TodoCounts {
	return { done: items.filter((item) => item.status.kind === "done").length, total: items.length };
}

/** `items` as a parent reads a child's list. */
export function todoProgress(items: readonly Todo[]): TodoProgress {
	return { ...todoCounts(items), unfinished: unfinishedLines(items) };
}

/** `1/2 done; t2 open: <text>`: a child's list in one line for its parent. */
export function describeProgress(progress: TodoProgress): string {
	return [`${progress.done}/${progress.total} done`, ...progress.unfinished].join("; ");
}

/** `t3 blocked: <reason>`, `t2 doing: <text>`: one line per item not done, for a parent reading a child's result. */
export function unfinishedLines(items: readonly Todo[]): string[] {
	return items
		.filter((item) => item.status.kind !== "done")
		.map((item) =>
			item.status.kind === "blocked"
				? `${item.id} blocked: ${item.status.reason}`
				: `${item.id} ${item.status.kind}: ${item.text}`,
		);
}

function openTodo(id: string, seed: TodoSeed): Todo {
	return {
		id,
		text: required(seed.text, "a todo needs text: what to do"),
		doneWhen: required(seed.doneWhen, `a todo needs done_when: what shows "${seed.text.trim()}" is done`),
		status: { kind: "open" },
	};
}

// Ids are never reused, so evidence naming `t3` keeps meaning the same item after later adds.
function nextNumber(items: readonly Todo[]): number {
	return Math.max(0, ...items.map((item) => Number(item.id.slice(1)))) + 1;
}

function replace(items: readonly Todo[], id: string, status: TodoStatus): Todo[] {
	find(items, id);
	return items.map((item) => (item.id === id ? { ...item, status } : item));
}

function find(items: readonly Todo[], id: string): Todo {
	const item = items.find((each) => each.id === id);
	if (item === undefined) {
		const ids = items.map((each) => each.id).join(", ");
		throw new Error(`no todo ${id}; the list has ${ids === "" ? "no items" : ids}`);
	}
	return item;
}

function required(text: string, rule: string): string {
	const trimmed = text.trim();
	if (trimmed === "") throw new Error(rule);
	return trimmed;
}

const Seed = obj({ text: str(), done_when: str() });

/** Todo items as a call gives them, `{"text", "done_when"}` each; `spawn(todos=...)` takes them too. */
export const TodoSeedsSchema = arr(Seed);

/** The items `TodoSeedsSchema` arguments name. */
export function seedsOf(items: Static<typeof TodoSeedsSchema>): TodoSeed[] {
	return items.map((item) => ({ text: item.text, doneWhen: item.done_when }));
}

const TodosParameters = union([
	obj({ action: lit("list") }),
	obj({ action: lit("intent"), text: str() }),
	obj({ action: lit("set"), items: TodoSeedsSchema }),
	obj({ action: lit("add"), text: str(), done_when: str() }),
	obj({ action: lit("start"), id: str(), by: opt(str()) }),
	obj({ action: lit("done"), id: str(), evidence: str() }),
	obj({ action: lit("block"), id: str(), reason: str() }),
]);

/** The `todos` tool, callable from cells only: reads or changes the calling conversation's todo list. */
export const todosTool: ToolRegistration<typeof TodosParameters> = defineTool({
	name: "todos",
	description:
		"Read or change this conversation's todo list: each item says what to do and what shows it is done, and is done only with evidence.",
	parameters: TodosParameters,
	// Programs read the items as data; their shape is `Todo` in todos.ts.
	structuredOutputSchema: unknown(),
	callers: ["tools"],
	async execute(args, api, context) {
		if (args.action === "list") return result(await api.snapshot(TodosDoc, api.conversationId, context));
		if (args.action === "intent") {
			const intent = required(args.text, "an intent needs text");
			await api.commit(async (tx) => {
				(await tx.doc(TodosDoc, api.conversationId)).intent = intent;
			}, context);
			return result(await api.snapshot(TodosDoc, api.conversationId, context));
		}
		const self = await identityOf(api, api.conversationId, context);
		const change = changeOf(args, self?.name ?? "session");
		await api.commit(async (tx) => {
			const doc = await tx.doc(TodosDoc, api.conversationId);
			doc.items = changeTodos(doc.items, change);
			if (self === undefined) return;
			// A subagent's progress goes into its record in the same commit, where its parent and the dashboard read it.
			const parent = await tx.doc(AgentsDoc, self.parentConversationId);
			parent.agents[self.name] = { ...parent.agents[self.name]!, todos: todoProgress(doc.items) };
		}, context);
		// The document's values belong to the commit; the list is read again once it is in.
		return result(await api.snapshot(TodosDoc, api.conversationId, context));
	},
});

function changeOf(
	args: Exclude<Static<typeof TodosParameters>, { action: "list" | "intent" }>,
	worker: string,
): TodoChange {
	switch (args.action) {
		case "set":
			return { kind: "set", items: seedsOf(args.items) };
		case "add":
			return { kind: "add", item: { text: args.text, doneWhen: args.done_when } };
		case "start":
			return { kind: "start", id: args.id, by: args.by ?? worker };
		case "done":
			return { kind: "done", id: args.id, evidence: args.evidence };
		case "block":
			return { kind: "block", id: args.id, reason: args.reason };
	}
}

function result(doc: { intent: string; items: Todo[] } | undefined) {
	const items = doc?.items ?? [];
	const { done, total } = todoCounts(items);
	const lines = items.map(
		(item) =>
			`${TODO_MARKS[item.status.kind]} ${item.id} ${item.text}${item.by === undefined ? "" : ` · ${item.by}`}`,
	);
	const intent = doc?.intent === undefined || doc.intent === "" ? [] : [doc.intent];
	const text =
		total === 0 && intent.length === 0 ? "no todos" : [...intent, `${done}/${total} done`, ...lines].join("\n");
	return { output: [{ type: "text" as const, text }], structuredOutput: items };
}
