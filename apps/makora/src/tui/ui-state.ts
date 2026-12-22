// The TUI's own state: which view is shown, the selected agent, whether tool cells are expanded and the todo panel open.
import type { ConversationId } from "@earendil-works/pi-durable";
import { INITIAL_PLAN, type PlanAction, type PlanState, reducePlan } from "./plan-state.ts";

/** A screen the diff view can be opened over. */
export type BaseView =
	| { readonly kind: "main" }
	/** The agents dashboard; `selected` is undefined until the rows are known, then the first row's conversation. */
	| { readonly kind: "agents"; readonly selected: ConversationId | undefined };

/** The screen on display. */
export type View =
	| BaseView
	/** The diff view, which keeps its own state (`diff-state.ts`); closing it returns to `from`. */
	| { readonly kind: "diff"; readonly from: BaseView }
	/** The review of the plan the model handed over; the screen keeps the plan and its scroll. Closing it returns to main. */
	| { readonly kind: "planReview" };

/** The TUI's state. */
export interface UiState {
	readonly view: View;
	/** Tool cells show their arguments and output tail. */
	readonly expanded: boolean;
	/** The todo panel is open above the dock. */
	readonly todos: boolean;
	/** The shown conversation had a todo list at the last read. */
	readonly todosPresent: boolean;
	/** The plan pane, beside the main screen when open. */
	readonly plan: PlanState;
}

/** A change to the UI state. */
export type UiAction =
	| { readonly type: "toggleExpanded" }
	| { readonly type: "toggleTodos" }
	/** A todo list appeared or the list went away: `present` is the shown conversation's list now. */
	| { readonly type: "todosPresent"; readonly present: boolean }
	| { readonly type: "openAgents" }
	/** Open the diff view over the current screen. */
	| { readonly type: "openDiff" }
	| { readonly type: "openPlanReview" }
	/** Leave a full-screen view: the diff view for the screen it was opened from, the dashboard for the main screen. */
	| { readonly type: "closeView" }
	| { readonly type: "showMain" }
	/** Move the agents view's selection by `delta` rows within `order`, the rows' display order. */
	| { readonly type: "moveSelection"; readonly delta: number; readonly order: readonly ConversationId[] }
	| { readonly type: "plan"; readonly action: PlanAction };

const MAIN: View = { kind: "main" };

/** The initial UI state. */
export const INITIAL_UI: UiState = {
	view: MAIN,
	expanded: false,
	todos: false,
	todosPresent: false,
	plan: INITIAL_PLAN,
};

/** The state after `action`. */
export function reduceUi(state: UiState, action: UiAction): UiState {
	switch (action.type) {
		case "toggleExpanded":
			return { ...state, expanded: !state.expanded };
		case "plan":
			return { ...state, plan: reducePlan(state.plan, action.action) };
		case "toggleTodos":
		case "todosPresent":
			return reduceTodos(state, action);
		case "moveSelection":
			return moveSelection(state, action);
		default:
			return reduceView(state, action);
	}
}

type TodosAction = Extract<UiAction, { type: "toggleTodos" | "todosPresent" }>;
type ViewAction = Extract<UiAction, { type: "openAgents" | "openPlanReview" | "openDiff" | "closeView" | "showMain" }>;

/** The todo panel's toggle, and a list appearing opening it once. */
function reduceTodos(state: UiState, action: TodosAction): UiState {
	switch (action.type) {
		case "toggleTodos":
			return { ...state, todos: !state.todos };
		case "todosPresent":
			return withTodosPresent(state, action.present);
	}
}

/** The agents view's selection: `delta` rows from the selected one, within the rows' display order. */
function moveSelection(state: UiState, action: Extract<UiAction, { type: "moveSelection" }>): UiState {
	if (state.view.kind !== "agents" || action.order.length === 0) return state;
	const at = state.view.selected === undefined ? 0 : Math.max(0, action.order.indexOf(state.view.selected));
	const next = Math.min(action.order.length - 1, Math.max(0, at + action.delta));
	return { ...state, view: { kind: "agents", selected: action.order[next] } };
}

/** Opening and closing the screens: the agents dashboard, the diff view, the plan review, back to main. */
function reduceView(state: UiState, action: ViewAction): UiState {
	switch (action.type) {
		case "openAgents":
			return { ...state, view: { kind: "agents", selected: undefined } };
		case "openPlanReview":
			return { ...state, view: { kind: "planReview" } };
		case "openDiff": {
			// The diff view opens over the main screen or the agents dashboard, not over itself or the review.
			if (state.view.kind === "diff" || state.view.kind === "planReview") return state;
			return { ...state, view: { kind: "diff", from: state.view } };
		}
		case "closeView":
			return { ...state, view: state.view.kind === "diff" ? state.view.from : MAIN };
		case "showMain":
			return { ...state, view: MAIN };
	}
}

/** The state when the shown conversation's todo list is `present`: a list appearing opens the panel once. */
function withTodosPresent(state: UiState, present: boolean): UiState {
	if (present === state.todosPresent) return state;
	// From then on the user's Ctrl+T owns it; only the list going empty and coming back opens it again.
	return present ? { ...state, todosPresent: true, todos: true } : { ...state, todosPresent: false };
}
