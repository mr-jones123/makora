// The todo panel: the shown conversation's todo list above the dock, one row per item with its "done when" dimmed
// below, opened and closed with `app.todos`.
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { TODO_MARKS, type Todo } from "../todos.ts";
import { theme } from "./theme.ts";

/** What the panel draws; read at each render. */
export interface TodosSource {
	/** The panel is open; closed, it draws nothing. */
	readonly open: boolean;
	readonly intent: string;
	readonly todos: readonly Todo[];
}

/** The panel's source from the TUI's open flag and the shown feed's state; empty before a feed is open. */
export function todosPanelSource(
	open: boolean,
	state: { readonly todos: readonly Todo[]; readonly todosIntent: string } | undefined,
): TodosSource {
	return { open, intent: state?.todosIntent ?? "", todos: state?.todos ?? [] };
}

/** The most rows the panel takes; a longer list shows a window around the item being worked on. */
export const MAX_TODO_ROWS = 12;

/** Two rows per item, the mark, id and text, then its "done when"; nothing while closed or empty. */
export class TodosPanel implements Component {
	readonly #source: () => TodosSource;

	constructor(source: () => TodosSource) {
		this.#source = source;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { open, intent, todos } = this.#source();
		if (!open || (todos.length === 0 && intent === "")) return [];
		const title = intent === "" ? [] : [truncateToWidth(theme.bold(theme.accent(intent)), width, "…")];
		if (todos.length === 0) return title;
		const { first, count } = todoWindow(todos, intent !== "");
		const lines = todos.slice(first, first + count).flatMap((item) => itemLines(item, width));
		const below = todos.length - first - count;
		return [
			...title,
			...(first === 0 ? [] : [theme.dim(`↑ ${first} more`)]),
			...lines,
			...(below === 0 ? [] : [theme.dim(`↓ ${below} more`)]),
		];
	}
}

/**
 * Which items fit in `MAX_TODO_ROWS`: all of them when they fit, else a window that starts one item before the one
 * worked on (or the first not done), a row kept for each marker it needs.
 */
export function todoWindow(
	todos: readonly Todo[],
	hasTitle = false,
): { readonly first: number; readonly count: number } {
	// The intent title takes one row above the items.
	const titleRows = hasTitle ? 1 : 0;
	if (todos.length * 2 + titleRows <= MAX_TODO_ROWS) return { first: 0, count: todos.length };
	const doing = todos.findIndex((item) => item.status.kind === "doing");
	const focus =
		doing === -1
			? Math.max(
					0,
					todos.findIndex((item) => item.status.kind !== "done"),
				)
			: doing;
	// Both markers take a row each; a window at an end needs only one, but keeping two keeps the arithmetic simple.
	const count = Math.max(1, Math.floor((MAX_TODO_ROWS - titleRows - 2) / 2));
	const first = Math.min(Math.max(0, focus - 1), todos.length - count);
	return { first, count };
}

const MARK_STYLES: Readonly<Record<Todo["status"]["kind"], (text: string) => string>> = {
	open: theme.muted,
	doing: theme.accent,
	done: theme.success,
	blocked: theme.warning,
};

function itemLines(item: Todo, width: number): string[] {
	const style = MARK_STYLES[item.status.kind];
	const text = item.status.kind === "done" ? theme.muted(item.text) : theme.text(item.text);
	const who = item.by === undefined ? "" : theme.muted(` · ${item.by}`);
	const head = `${style(TODO_MARKS[item.status.kind])} ${style(item.id)} ${text}${who}`;
	const below = item.status.kind === "blocked" ? `blocked: ${item.status.reason}` : `done when: ${item.doneWhen}`;
	return [truncateToWidth(head, width, "…"), truncateToWidth(theme.dim(`    ${below}`), width, "…")];
}
