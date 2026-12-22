import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { changeTodos, type Todo } from "../src/todos.ts";
import { dockLine } from "../src/tui/bars.ts";
import { MAX_TODO_ROWS, TodosPanel } from "../src/tui/todos-panel.ts";
import { INITIAL_UI, reduceUi } from "../src/tui/ui-state.ts";

/** `n` open items `t1`..`tn`, each done when its test passes. */
function list(n: number): Todo[] {
	const items = Array.from({ length: n }, (_, index) => ({
		text: `step ${index + 1}`,
		doneWhen: `test ${index + 1} passes`,
	}));
	return changeTodos([], { kind: "set", items });
}

const render = (todos: readonly Todo[], open = true, width = 80, intent = "") =>
	new TodosPanel(() => ({ open, intent, todos })).render(width).map((line) => stripTerminalSequences(line));

describe("the todo panel", () => {
	it("draws each item's mark, id and text, then its done-when or why it is blocked", () => {
		let todos = changeTodos(list(4), { kind: "done", id: "t1", evidence: "test 1: ok" });
		todos = changeTodos(todos, { kind: "start", id: "t2" });
		todos = changeTodos(todos, { kind: "block", id: "t4", reason: "needs a key" });
		assert.deepEqual(render(todos), [
			"● t1 step 1",
			"    done when: test 1 passes",
			"◐ t2 step 2",
			"    done when: test 2 passes",
			"○ t3 step 3",
			"    done when: test 3 passes",
			"⊘ t4 step 4",
			"    blocked: needs a key",
		]);
	});

	it("draws the intent title first, with the items below it", () => {
		const lines = render(list(2), true, 80, "Ship the importer");
		assert.deepEqual(lines.slice(0, 2), ["Ship the importer", "○ t1 step 1"]);
		assert.equal(lines[1], "○ t1 step 1");
	});

	it("draws the intent alone when the list is empty, and nothing while closed", () => {
		assert.deepEqual(render([], true, 80, "Ship the importer"), ["Ship the importer"]);
		assert.deepEqual(render(list(2), false, 80, "Ship the importer"), []);
	});

	it("keeps the intent title and a long list within the rows and the width", () => {
		const todos = changeTodos(list(20), { kind: "start", id: "t10" });
		const lines = render(todos, true, 40, "A very long intent title that is cut to the panel's width");
		assert.ok(lines.length <= MAX_TODO_ROWS);
		assert.ok(lines.every((line) => visibleWidth(line) <= 40));
	});

	it("draws nothing while closed or while the list is empty", () => {
		assert.deepEqual(render(list(2), false), []);
		assert.deepEqual(render([]), []);
	});

	it("keeps a long list within its rows, around the item worked on, counting the rest", () => {
		const todos = changeTodos(list(20), { kind: "start", id: "t10" });
		const lines = render(todos);
		assert.ok(lines.length <= MAX_TODO_ROWS);
		assert.equal(lines[0], "↑ 8 more");
		assert.equal(lines[1], "○ t9 step 9");
		assert.equal(lines[3], "◐ t10 step 10");
		assert.equal(lines.at(-1), "↓ 7 more");
	});

	it("shows who is working on a started item after its text", () => {
		const todos = changeTodos(list(2), { kind: "start", id: "t1", by: "writer" });
		assert.equal(render(todos)[0], "◐ t1 step 1 · writer");
	});

	it("keeps every line within the width", () => {
		const todos = changeTodos([], { kind: "set", items: [{ text: "x".repeat(200), doneWhen: "y".repeat(200) }] });
		assert.ok(render(todos, true, 40).every((line) => visibleWidth(line) <= 40));
	});

	it("opens and closes with the toggle", () => {
		const open = reduceUi(INITIAL_UI, { type: "toggleTodos" });
		assert.equal(open.todos, true);
		assert.equal(reduceUi(open, { type: "toggleTodos" }).todos, false);
	});

	it("opens by itself when a todo list appears, then the toggle owns it until the list goes and comes back", () => {
		const appeared = reduceUi(INITIAL_UI, { type: "todosPresent", present: true });
		assert.equal(appeared.todos, true);
		const closed = reduceUi(appeared, { type: "toggleTodos" });
		assert.equal(closed.todos, false);
		// The same list stays: nothing reopens it.
		assert.equal(reduceUi(closed, { type: "todosPresent", present: true }).todos, false);
		const gone = reduceUi(closed, { type: "todosPresent", present: false });
		assert.equal(reduceUi(gone, { type: "todosPresent", present: true }).todos, true);
	});
});

describe("the dock's todo item", () => {
	const dock = { running: 0, waiting: 0, worktrees: 0, jobs: 0, context: "auto-compact on" };

	it("shows done of total and the item worked on, before the kernel and compaction state", () => {
		let todos = changeTodos(list(5), { kind: "done", id: "t1", evidence: "ok" });
		todos = changeTodos(todos, { kind: "done", id: "t2", evidence: "ok" });
		todos = changeTodos(todos, { kind: "start", id: "t3" });
		const line = stripTerminalSequences(dockLine({ ...dock, todos, kernel: { state: "running", variables: 3 } }));
		assert.match(line, / · todos 2\/5 · t3 step 3 · py running 3 vars · auto-compact on$/);
	});

	it("is left out while the list is empty", () => {
		assert.doesNotMatch(stripTerminalSequences(dockLine({ ...dock, todos: [] })), /todos/);
	});
});
