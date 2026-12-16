// The todo panel: the shown conversation's todo list above the dock, one row per item with its "done when" dimmed
// below, opened and closed with `app.todos`.
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { TODO_MARKS, type Todo } from "../todos.ts";
import { theme } from "./theme.ts";

/** What the panel draws; read at each render. */
export interface TodosSource {
	/** The panel is open; closed, it draws nothing. */
	readonly open: boolean;
	readonly todos: readonly Todo[];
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
		const { open, todos } = this.#source();
		if (!open || todos.length === 0) return [];
		const { first, count } = todoWindow(todos);
		const lines = todos.slice(first, first + count).flatMap((item) => itemLines(item, width));
		const below = todos.length - first - count;
		return [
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
export function todoWindow(todos: readonly Todo[]): { readonly first: number; readonly count: number } {
	if (todos.length * 2 <= MAX_TODO_ROWS) return { first: 0, count: todos.length };
	const doing = todos.findIndex((item) => item.status.kind === "doing");
	const focus =
		doing === -1
			? Math.max(
					0,
					todos.findIndex((item) => item.status.kind !== "done"),
				)
			: doing;
	// Both markers take a row each; a window at an end needs only one, but keeping two keeps the arithmetic simple.
	const count = Math.max(1, Math.floor((MAX_TODO_ROWS - 2) / 2));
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
	const head = `${style(TODO_MARKS[item.status.kind])} ${style(item.id)} ${text}`;
	const below = item.status.kind === "blocked" ? `blocked: ${item.status.reason}` : `done when: ${item.doneWhen}`;
	return [truncateToWidth(head, width, "…"), truncateToWidth(theme.dim(`    ${below}`), width, "…")];
}
