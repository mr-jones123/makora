// The `makora-agents` extension: the subagent tools cells call, the anchor task that drives each child, and the hooks
// that give a child its worktree back before a cell and keep its spend under its budget.
import {
	defineExtension,
	type Extension,
	GenerationTask,
	hook,
	hookTask,
	type ToolRegistration,
	ToolTask,
	UsageDoc,
} from "@earendil-works/pi-durable";
import type { GitWrites } from "../git/writes.ts";
import type { KernelManager } from "../kernel/manager.ts";
import type { PstackConfig } from "../pstack.ts";
import type { JobRunner } from "../repl/jobs.ts";
import { totalCost } from "../usage.ts";
import { createAnchor } from "./anchor.ts";
import { CostStop } from "./budget.ts";
import { createControlTools } from "./control.ts";
import { AgentsDoc } from "./docs.ts";
import { identityOf } from "./family.ts";
import { sendTool } from "./messaging.ts";
import { agentsTool } from "./read.ts";
import { createSpawnTool } from "./spawn.ts";
import { finishTool } from "./verdict.ts";
import { createWaitTools } from "./wait.ts";
import { restoreAgentWorktree, type SetupPolicy, type WorktreeRoots } from "./worktree.ts";

/** What the subagents of one session run on. */
export type AgentsOptions = {
	readonly kernels: KernelManager;
	/** The session's background jobs, stopped with a child that is stopped or removed. */
	readonly jobs: JobRunner;
	/** The session's git writes, one at a time per repository. */
	readonly git: GitWrites;
	readonly sessionId: string;
	/** The cwd of a conversation whose agent sets none. */
	readonly defaultCwd: string;
	/** Read at each spawn, so a settings change applies to the next child. */
	readonly roots: () => WorktreeRoots;
	readonly maxRunning: () => number;
	readonly setup: SetupPolicy;
	/** The user's settings file, where setup approvals go. */
	readonly settingsFile: string;
	/** The pstack tiers a spawn's `model="code"` or `model="judge"` resolves to, read at each spawn. */
	readonly pstack: () => PstackConfig;
	/** Tell the user something about the session. */
	readonly notify: (message: string) => void;
};

/** The subagents of one session: their extension, and `wait_agents`, which the model is offered next to `python`. */
export type Agents = { readonly extension: Extension; readonly waitAgents: ToolRegistration };

/** The subagent tools, tasks and hooks over `options`. */
export function createAgents(options: AgentsOptions): Agents {
	const anchor = createAnchor({
		kernels: options.kernels,
		jobs: options.jobs,
		git: options.git,
		maxRunning: options.maxRunning,
		setup: options.setup,
		settingsFile: options.settingsFile,
		notify: options.notify,
	});
	const spawn = createSpawnTool({
		sessionId: options.sessionId,
		roots: options.roots,
		defaultCwd: options.defaultCwd,
		anchor,
		pstack: options.pstack,
		notify: options.notify,
	});
	const waits = createWaitTools(options.maxRunning);
	const extension = defineExtension({
		name: "makora-agents",
		tools: [
			spawn,
			waits.collect,
			sendTool,
			...createControlTools({
				kernels: options.kernels,
				jobs: options.jobs,
				git: options.git,
				defaultCwd: options.defaultCwd,
			}),
			agentsTool,
			finishTool,
			waits.waitAgents,
		],
		tasks: [anchor, CostStop],
		hooks: [
			hook(ToolTask, {
				// A worktree deleted when the child's last run settled, a review checkout in a cleaned temp folder, or one
				// deleted by hand comes back before the child's next cell runs in it, with the approved setup command run.
				beforeTool: async (call, api, context) => {
					if (call.name !== "python") return undefined;
					const self = await identityOf(api, api.conversationId, context);
					if (self === undefined) return undefined;
					const record = (await api.snapshot(AgentsDoc, self.parentConversationId, context))?.agents[self.name];
					if (record === undefined) return undefined;
					const signal = context.abortSignal ?? new AbortController().signal;
					const restored = await restoreAgentWorktree(record.worktree, options.setup, options.git, signal);
					// A throw blocks the cell with the error, which the child reads; the folder is there for its next cell.
					if (restored.kind === "failed") {
						throw new Error(`${restored.detail}; this cell did not run, the next one will\n${restored.output}`);
					}
					return undefined;
				},
			}),
			hook(GenerationTask, {
				// Spend is checked after each tool round; past the budget the child's anchor stops it.
				afterTools: async (_assistant, _results, api, context) => {
					const self = await identityOf(api, api.conversationId, context);
					if (self === undefined) return undefined;
					const doc = await api.snapshot(AgentsDoc, self.parentConversationId, context);
					const record = doc?.agents[self.name];
					const usd = record?.budget.usd;
					if (usd === undefined || record?.state.kind !== "running") return undefined;
					const spent = totalCost(await api.snapshot(UsageDoc, api.conversationId, context));
					if (spent <= usd) return undefined;
					const { anchor: anchorId, round } = doc!.runtime[self.name]!;
					const detail = `spent $${spent.toFixed(4)} of $${usd}`;
					return { tasks: [hookTask(CostStop, { anchor: anchorId, round, detail })] };
				},
			}),
		],
	});
	return { extension, waitAgents: waits.waitAgents };
}
