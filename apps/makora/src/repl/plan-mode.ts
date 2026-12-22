// Plan mode: a conversation whose cells may write only one plan file, under the session's plans folder. The mode is a
// document per conversation; a cell gets a `PlanGuard` from it, and the system prompt says what the mode asks for.
import { join, resolve, sep } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";

/** `makora.plan-mode` on a conversation: whether its cells may write only the plan under the session's plans folder. */
export const PlanModeDoc = defineDoc<{ on: boolean }>({
	kind: "makora.plan-mode",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ on: false }),
	checkpointWhen: () => true,
});

/** How a plan-mode check ends: the call runs, or it is refused with the message the cell raises. */
export type PlanVerdict = { readonly kind: "run" } | { readonly kind: "refused"; readonly message: string };

/** The session's plans folder, the only place a cell of a plan-mode conversation may write. */
export function planDir(home: string, sessionId: string): string {
	return join(home, "plans", sessionId);
}

/** The prompt section telling the model of a plan-mode conversation what to write and where. */
export function planSectionText(dir: string): string {
	return `Plan mode is on. Do not change code: the only file you may write is a plan under ${dir}. Review subagents and jobs are allowed: \`await spawn(name, brief, mode="review")\` runs a child in its own checkout at HEAD, and \`await bash("...", yield_after=10)\` starts a job read with \`await r.job.result()\`. Write the plan as markdown with a heading per step, the tradeoffs you rejected, and mermaid fenced blocks for flows. When the plan is ready, call \`plan_ready(path)\` and end your turn; the user approves it in a review screen.`;
}

const RUN: PlanVerdict = { kind: "run" };

/** Plan mode for one cell: refuses a `write()` or `edit()` of a path outside the conversation's plans folder. */
export class PlanGuard {
	readonly #on: boolean;
	readonly #dir: string;
	readonly #cwd: string;

	/** `cwd` is the cell's working directory, which a relative path resolves against, as the tools resolve it. */
	constructor(plan: { readonly on: boolean; readonly dir: string; readonly cwd: string }) {
		this.#on = plan.on;
		this.#dir = resolve(plan.dir);
		this.#cwd = resolve(plan.cwd);
	}

	/**
	 * Check nested call `name` before it runs. `args` are the kernel's params, wire input; a path Durable's schema would
	 * refuse is left to the tool, which reports it.
	 */
	check(name: string, args: Readonly<Record<string, unknown>>): PlanVerdict {
		if (!this.#on) return RUN;
		if (name !== "write" && name !== "edit") return RUN;
		if (typeof args.path !== "string") return RUN;
		const path = resolve(this.#cwd, args.path);
		if (path === this.#dir || path.startsWith(`${this.#dir}${sep}`)) return RUN;
		return {
			kind: "refused",
			message: `plan mode: write the plan under ${this.#dir}, not the code (write ${path} was refused)`,
		};
	}
}
