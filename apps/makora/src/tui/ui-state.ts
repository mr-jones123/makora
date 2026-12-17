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
	/** The plan pane, beside the main screen when open. */
	readonly plan: PlanState;
}

/** A change to the UI state. */
export type UiAction =
	| { readonly type: "toggleExpanded" }
	| { readonly type: "toggleTodos" }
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
export const INITIAL_UI: UiState = { view: MAIN, expanded: false, todos: false, plan: INITIAL_PLAN };

/** The state after `action`. */
export function reduceUi(state: UiState, action: UiAction): UiState {
	switch (action.type) {
		case "toggleExpanded":
			return { ...state, expanded: !state.expanded };
		case "toggleTodos":
			return { ...state, todos: !state.todos };
		case "plan":
			return { ...state, plan: reducePlan(state.plan, action.action) };
		case "openAgents":
			return { ...state, view: { kind: "agents", selected: undefined } };
		case "openPlanReview":
			return { ...state, view: { kind: "planReview" } };
		case "openDiff":
			return state.view.kind === "diff" || state.view.kind === "planReview"
				? state
				: { ...state, view: { kind: "diff", from: state.view } };
		case "closeView":
			return { ...state, view: state.view.kind === "diff" ? state.view.from : MAIN };
		case "showMain":
			return { ...state, view: MAIN };
		case "moveSelection": {
			if (state.view.kind !== "agents" || action.order.length === 0) return state;
			const at = state.view.selected === undefined ? 0 : Math.max(0, action.order.indexOf(state.view.selected));
			const next = Math.min(action.order.length - 1, Math.max(0, at + action.delta));
			return { ...state, view: { kind: "agents", selected: action.order[next] } };
		}
	}
}
