// The plan pane's own state: whether it is open, its scroll offset and the focused heading or step.
export type PlanState = { readonly open: boolean; readonly offset: number; readonly focused: number };

export type PlanAction =
	| { readonly type: "toggle" }
	| { readonly type: "close" }
	| { readonly type: "scroll"; readonly delta: number }
	| { readonly type: "page"; readonly delta: number }
	| { readonly type: "moveFocus"; readonly delta: number };

export const INITIAL_PLAN: PlanState = { open: false, offset: 0, focused: 0 };

/** The pane state after `action`; offsets and focus clamp at zero, the host clamps them to the content. */
export function reducePlan(state: PlanState, action: PlanAction): PlanState {
	switch (action.type) {
		case "toggle":
			return { ...state, open: !state.open };
		case "close":
			return { ...state, open: false };
		case "scroll":
		case "page":
			return { ...state, offset: Math.max(0, state.offset + action.delta) };
		case "moveFocus":
			return { ...state, focused: Math.max(0, state.focused + action.delta) };
	}
}
