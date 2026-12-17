// The text agents exchange: a child's first input (its task and brief), a finished child's result for its parent, and
// a message between agents. The model reads the XML; the transcript keeps the same facts as entry data for the TUI.
// Also the notice about a child's worktree setup that its transcript and its parent's show.
import { tildify } from "../paths.ts";
import { describeProgress } from "../todos.ts";
import { describeCheck } from "./checks.ts";
import type { Relationship } from "./docs.ts";
import type { AgentRecord, AgentResult, AgentState, CheckReport } from "./types.ts";
import type { Preparation } from "./worktree.ts";

/** The entry kind of a child's result delivered to its parent. */
export const AGENT_RESULT_ENTRY = "makora.agent-result";
/** The entry kind of a message from another agent. */
export const AGENT_MESSAGE_ENTRY = "makora.agent-message";

/** The data of an `AGENT_RESULT_ENTRY` entry. */
export type AgentResultData = { readonly name: string; readonly state: AgentState };
/** The data of an `AGENT_MESSAGE_ENTRY` entry. */
export type AgentMessageData = { readonly from: string; readonly relationship: Relationship; readonly text: string };

/**
 * The child's first input: its task in `<agent_task>`, then what it needs to know to work and hand back, including a
 * setup command that was not approved (`prepared`).
 */
export function agentBrief(
	record: AgentRecord,
	parent: string,
	siblings: readonly string[],
	prepared: Preparation | undefined,
): string {
	const { worktree, budget } = record;
	const where =
		worktree.kind === "shared"
			? `You share your parent's folder ${worktree.cwd}: there is no git repository, so your changes land there directly.`
			: record.mode === "review"
				? `You work in your own checkout ${worktree.cwd}, detached at ${worktree.baseRef} (${worktree.baseCommit.slice(0, 7)}).`
				: `You work in your own worktree ${worktree.cwd} on branch ${worktree.branch}, from ${worktree.baseRef} (${worktree.baseCommit.slice(0, 7)}).`;
	const compared =
		worktree.kind === "shared"
			? "Your parent's host cannot see which files you changed in the shared folder, so your claims reach your parent unverified, apart from checks the host runs: claim only what you can back."
			: `Your parent's host compares your claims with what ${record.mode === "review" ? "changed in your checkout" : "your branch actually changed"} and may run checks of its own, so claim only what you can back.`;
	const handBack =
		worktree.kind === "shared"
			? "Your changes are in your parent's folder as you make them. Hand back a short summary of what you changed as your final answer."
			: record.mode === "review"
				? "Hand back your findings as your final answer. Change nothing that matters: this checkout and anything you change in it are deleted when you finish."
				: "Hand back commit-ready work in your worktree and a short summary of what you changed as your final answer. makora commits what you leave uncommitted and deletes the folder when you finish; your work reaches your parent only when it merges your branch.";
	const retries =
		record.retry === undefined
			? ""
			: ` If one fails, you get the failures and ${record.retry} more ${record.retry === 1 ? "try" : "tries"}.`;
	const hostChecks =
		record.checks === undefined
			? []
			: [
					`The host runs these checks on your work when you finish: ${record.checks.map(describeCheck).join("; ")}.${retries}`,
				];
	const limits = [
		...(budget.usd === undefined ? [] : [`$${budget.usd}`]),
		...(budget.minutes === undefined ? [] : [`${budget.minutes} minutes`]),
	];
	const family = siblings.length === 0 ? "" : ` Your siblings: ${siblings.join(", ")}.`;
	const todos =
		record.todos === undefined
			? []
			: [
					`${parent} set your todo list (${record.todos.total} items, \`todos.list()\`): \`await todos.start(id)\` each as you begin it and \`await todos.done(id, evidence)\` when its done_when holds, or \`await todos.block(id, reason)\`. Your parent sees which are done.`,
				];
	const setup =
		prepared?.kind === "skipped"
			? [
					`The project's worktree setup command did not run, because the user has not approved it: \`${prepared.request.command}\`. Install what you need yourself, or tell your parent.`,
				]
			: [];
	return [
		`<agent_task name="${record.name}" mode="${record.mode}">`,
		record.task,
		"</agent_task>",
		"",
		`You are the subagent "${record.name}", started by ${parent}. ${where}`,
		`Budget: ${limits.join(", ")}.`,
		...setup,
		...todos,
		handBack,
		`Before your final answer, call \`await finish(status, summary, evidence=[...], changed_files=[...])\`. \`status\` is "passed", "failed" or "partial"; "passed" needs evidence: what you ran and saw, or \`{"ref": "path:line", "quote": "text"}\`. \`changed_files\` lists the files you changed. ${compared} You can call \`finish\` again to replace it.`,
		...hostChecks,
		`Message your parent or siblings with \`await send(name, text)\` ("parent" for ${parent}).${family}`,
	].join("\n");
}

/**
 * The notice about a child's worktree setup: the command's output, why the worktree could not be added, or that the
 * command is not approved and how to approve it.
 */
export function setupNotice(prepared: Exclude<Preparation, { readonly kind: "ready" }>, settingsFile: string): string {
	if (prepared.kind !== "skipped") return prepared.output;
	const { repository, command, sha256 } = prepared.request;
	return [
		`Skipped the worktree setup command: it is not approved for ${tildify(repository)}.`,
		`$ ${command}`,
		`To approve it, start makora (not print mode) in this repository and approve it when a subagent needs it, or add ${JSON.stringify({ repository, sha256 })} to "agents.approvedSetups" in ${tildify(settingsFile)}.`,
	].join("\n");
}

/** What the parent reads when a child it is not waiting on finishes. */
export function agentResultText(name: string, state: AgentState): string {
	return `<agent_result name="${name}" state="${state.kind}">\n${describeState(state) || state.kind}\n</agent_result>`;
}

/** A message from another agent as its receiver reads it; the sender is decided by the host, never by Python. */
export function agentMessageText(message: AgentMessageData): string {
	return `<agent_message from="${message.from}" relationship="${message.relationship}">\n${message.text}\n</agent_message>`;
}

/** What a child's state says beyond its kind: its summary, branch head and diff stat, or why it stopped. */
export function describeState(state: AgentState): string {
	switch (state.kind) {
		case "queued":
		case "running":
		case "removed":
			return "";
		case "stopped": {
			const attempt = state.attempts === undefined ? "" : ` (attempt ${state.attempts}, after its checks failed)`;
			return `${state.reason}${state.detail === undefined ? "" : `: ${state.detail}`}${attempt}`;
		}
		case "done":
		case "merged": {
			const { result } = state;
			const head =
				result.mode === "write"
					? `${state.kind === "merged" ? `merged as ${state.mergeCommit.slice(0, 7)}; ` : ""}head ${result.headCommit.slice(0, 7)}, ${result.diffStat.files} files +${result.diffStat.added} -${result.diffStat.removed}\n`
					: "";
			const check = describeCheckReport(result);
			const todos = result.todos === undefined ? "" : `todos ${describeProgress(result.todos)}\n`;
			return `${head}${check === "" ? "" : `${check}\n`}${todos}${result.summary}`;
		}
	}
}

/** What the host found when a child ended: the outcome in a line, then each failed check, unobserved and unreported files. */
function describeCheckReport(result: AgentResult): string {
	const { check, verdict } = result;
	if (check === undefined) return "";
	const passed = check.checks?.filter((each) => each.passed).length ?? 0;
	const facts = [
		...(verdict === undefined ? [] : [`verdict ${verdict.status}`]),
		...(passed === 0 ? [] : [`${passed} check${passed === 1 ? "" : "s"} passed`]),
	];
	const lines = [`check: ${headline(check)}${facts.length === 0 ? "" : ` (${facts.join("; ")})`}`];
	for (const failed of check.checks?.filter((each) => !each.passed) ?? []) {
		lines.push(`  failed ${failed.check}: ${failed.evidence.replaceAll("\n", "\n    ")}`);
	}
	if (check.unobserved !== undefined) lines.push(`  claimed but not changed: ${check.unobserved.join(", ")}`);
	if (check.unreported !== undefined) lines.push(`  changed but not claimed: ${check.unreported.join(", ")}`);
	return lines.join("\n");
}

function headline(check: CheckReport): string {
	const attempts = check.attempts === undefined ? "" : ` after ${check.attempts} attempts`;
	switch (check.outcome) {
		case "unverified":
			return `unverified, ${check.reason}${attempts}`;
		case "checks_failed":
			return `checks failed${attempts}${check.reason === undefined ? "" : `; ${check.reason}`}`;
		case "verified":
		case "contradicted":
			return `${check.outcome}${check.attempts === undefined ? "" : ` on attempt ${check.attempts}`}`;
	}
}

/**
 * The input that runs a child again after its checks failed: which attempt this was, each failure with its evidence, and
 * what to do.
 */
export function checksFailedText(check: CheckReport, attempt: number, of: number): string {
	const failures = (check.checks ?? [])
		.filter((each) => !each.passed)
		.map((each) => `- ${each.check}: ${each.evidence.replaceAll("\n", "\n  ")}`);
	return [
		`<checks_failed attempt="${attempt}" of="${of}">`,
		"The host ran your checks on your work and these failed:",
		...failures,
		"Fix what they show, check it yourself, then call `finish(...)` again and give your final answer.",
		"</checks_failed>",
	].join("\n");
}

/** A child's state as a line `name: kind` followed by what it says beyond its kind. */
export function stateLines(name: string, state: AgentState): string {
	const more = describeState(state);
	return more === "" ? `${name}: ${state.kind}` : `${name}: ${state.kind}\n${more}`;
}
