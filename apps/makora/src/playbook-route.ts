// The playbook router: a message the user sends that asks for engineering work opens its run with the poteto-mode
// playbook that fits it (or a bundled skill that serves as one), whole, before the first edit. A port of Ultron's playbook routing (MIT): a model followed a
// playbook it was shown before acting, and not one it was only pointed at.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EntryDraft } from "@earendil-works/pi-durable";

/** The entry kind of a routed playbook in a transcript. */
export const PLAYBOOK_ENTRY = "makora.playbook";

/** What a playbook entry keeps: the playbook's file stem and title. */
export type PlaybookData = { readonly playbook: string; readonly title: string };

/** Where a route leads: a poteto-mode playbook, or a bundled skill whose whole file serves as one. */
type Target = { readonly file: string; readonly title: string; readonly source: "playbook" | "skill" };

/** (target, request pattern), first match wins. Ultron's routes, plus the ones for makora's playbooks and skills. */
const ROUTES: readonly (readonly [Target, RegExp])[] = [
	[
		playbook("babysit", "Babysit"),
		/\b(babysit|get (this|the) pr green|fix ci|address review comments?|resolve review threads?)\b/i,
	],
	[playbook("shipping", "Shipping"), /\b(land|merge|ship) (the|this) stack\b/i],
	[
		playbook("opening-a-pr", "Opening a PR"),
		/\b((open|create|submit|file) (a |the )?(pr|pull request)|gh pr create)\b/i,
	],
	[
		playbook("worktree-cleanup", "Worktree cleanup"),
		/\b((clean ?up|prune|remove) (old |stale |merged )?worktrees?)\b/i,
	],
	// Pause safely is for an explicit request only: "keep going" must never reach it.
	[
		playbook("pause-safely", "Pause safely"),
		/\b(pause (safely|here|now|the (work|run|task))|stop (here|now) so (i|we|you) can (resume|pick (it )?up))\b/i,
	],
	[
		playbook("session-pickup", "Session pickup"),
		/\b(pick up where|take over (the|this|from)|resume (the|this|that|my|our) (work|session|task|run))\b/i,
	],
	[
		playbook("autonomous-run", "Autonomous run"),
		/\b(don'?t stop until|without stopping|keep going until|autonomously|unattended)\b/i,
	],
	// TLA+ ends in a symbol, so no word boundary can follow it.
	[
		skill("verify-rules", "Formal verification"),
		/\b(formal(ly)? (verif\w*|model\w*|proofs?|check\w*)|model[- ]check\w*|every (interleaving|step order)|prove (that )?.{0,40}?(is correct|holds|invariants?)|tla\+)/i,
	],
	[
		playbook("hillclimb", "Hillclimb"),
		/\b(hill-?climb\w*|keep (improving|iterating)|iterate until|(get|bring) .{1,40}? (under|below) \d|\d+ ?% (better|faster|smaller|lower|less))/i,
	],
	[
		playbook("authoring-a-skill", "Authoring a skill"),
		/\b((write|create|edit|author|update) (a |the )?(new )?(skill|SKILL\.md))\b/i,
	],
	[playbook("eval", "Eval"), /\b(run an? eval|eval(uate)? (this|the) (skill|prompt|change))\b/i],
	[
		playbook("runtime-forensics", "Runtime forensics"),
		/\b(memory leak|idle spin|cpu spike|deadlock|hang(s|ing)? indefinitely)\b/i,
	],
	[playbook("trace-forensics", "Trace forensics"), /\b(flamegraph|heap snapshot|cpu profile|perf trace)\b/i],
	[playbook("prototype", "Prototype"), /\b(prototype|quick spike|throwaway sketch)\b/i],
	[playbook("multi-phase-plan", "Multi-phase plan"), /\b(multi-?phase plan|stacked prs?|migration plan)\b/i],
	[
		skill("project-notes", "Project notes"),
		/\b(save (this|it) to (my |the )?(notes|vault|obsidian)|write (this|it) up|obsidian note|project notes)\b/i,
	],
	[
		skill("review", "Review"),
		/\b(code review|review (the|this|my|our) (code|diff|changes|pr|pull request|branch|readme|docs?|documentation)|review it)\b/i,
	],
	[
		skill("technical-docs", "Technical docs"),
		/\b(write|rewrite|update|improve|draft) (the |a |our )?(readme|docs?|documentation|design doc|reference)\b|\b(technical docs|document (this|the|it)|explain (this|the) (feature|design) in the docs?)\b/i,
	],
	[
		skill("plan", "Plan"),
		/\b(let'?s? |we should |help me |i want to )?(plan|design|think through) (this|it|out|mode|the \w+)\b|\bwrite (a|the) plan\b/i,
	],
	[
		playbook("bug-fix", "Bug fix"),
		/\b(fix(es)?|bug|broken|crash(es|ing)?|regression|fails?|failing|doesn'?t work|not working|wrong)\b/i,
	],
	[playbook("perf-issue", "Perf issue"), /\b(slow(er|ness)?|perf(ormance)?|latency|speed (it )?up|faster)\b/i],
	[
		playbook("refactoring", "Refactoring"),
		/\b(refactor\w*|rename\w*|extract|inline|restructure|reorgani[sz]e|clean ?up|split (up )?|move \w+ (to|into))\b/i,
	],
	[
		playbook("feature", "Feature"),
		/\b(add|implement|build|support|introduce|create|make it|integrate|new (option|flag|command|endpoint|page)|i (want|need) (a|an|it to|makora to|this to|the \w+ to))\b/i,
	],
	[
		playbook("investigation", "Investigation"),
		/\b(how (does|do|is)|why (does|do|is)|investigate|explain|are we sure|check|compare|measure|audit|analy[sz]e|look (at|into)|find out|what (can|else|do|does|is|are)|want to (know|understand))\b/i,
	],
];

function playbook(file: string, title: string): Target {
	return { file, title, source: "playbook" };
}

function skill(file: string, title: string): Target {
	return { file, title, source: "skill" };
}

// The playbooks that change code: a question opens none of them, and falls to Investigation.
const CHANGES_CODE = new Set([
	"babysit",
	"shipping",
	"opening-a-pr",
	"worktree-cleanup",
	"authoring-a-skill",
	"prototype",
	"multi-phase-plan",
	"autonomous-run",
	"hillclimb",
	"bug-fix",
	"refactoring",
	"feature",
]);
const INVESTIGATION = playbook("investigation", "Investigation");
// A long message is mostly pasted material whose words are not the user's: the request stands before or after it.
const EDGE_WORDS = 40;
const QUESTION =
	/^(so |i see,? |and |but |also |ok(ay)?,? )*(what'?s?|why|how|is|are|was|were|does|did|which|where|who|when|do (we|you|i|they))\b/i;
const STATUS = /^(so |i see,? |and |but |also |ok(ay)?,? )*(did|is|are|was|were|has|have)\b/i;
// "lets add a flag?" and "fix the parser, and what broke it?" ask for the change.
const REQUEST =
	/^(ok(ay)?,? |so |and |also |yes,? )*(lets|let's|please|fix|add|implement|build|make|create|rename|refactor|clean ?up|prune|babysit|open|ship|land|prototype|eval(uate)?|investigate|debug|trace|pause|resume|pick up|verify|formally|model[- ]check|hill-?climb|review|document|draft|write|i (want|need) (a|an|it to|makora to|this to|the \w+ to))\b/i;
// "how do I fix the failing test" asks for the fix.
const FIX = /\b(fix|repair|solve)\b/i;
// A document to write is not a feature to build.
const DOCUMENT = /\b(write-?up|slides?|decision matrix|presentation|pdf|diagram)\b/i;

/** Where a message the user sends leads (a playbook or a skill), or undefined when it asks for none. */
export function routePlaybook(text: string): Target | undefined {
	const words = text.split(/\s+/).filter((word) => word !== "");
	if (text.trimStart().startsWith("/") || words.length < 2) return undefined;
	const read = edgeWindow(words);
	const request = REQUEST.test(read);
	if (words.length < 5 && !request) return undefined;
	const question = !request && readsAsQuestion(read);
	const found = ROUTES.find(([target, pattern]) => allowed(target.file, question, read) && pattern.test(read));
	if (found !== undefined) return found[0];
	return question ? INVESTIGATION : undefined;
}

function edgeWindow(words: readonly string[]): string {
	return words.length > 2 * EDGE_WORDS
		? [...words.slice(0, EDGE_WORDS), ...words.slice(-EDGE_WORDS)].join(" ")
		: words.join(" ");
}

function allowed(file: string, question: boolean, read: string): boolean {
	if (question && CHANGES_CODE.has(file)) return false;
	return !(file === "feature" && DOCUMENT.test(read));
}

function readsAsQuestion(read: string): boolean {
	return read.endsWith("?") || STATUS.test(read) || (QUESTION.test(read) && !FIX.test(read));
}

// A playbook longer than this is named, not added whole: it would crowd the message it is for.
const MAX_PLAYBOOK_CHARS = 5000;

/**
 * The entry that opens the run of `text` with its playbook or skill from `skills` (makora's bundled skills folder),
 * unless `shown` has it (shown since the last compaction) or there is none.
 */
export function playbookEntry(
	text: string,
	skills: string,
	shown: ReadonlySet<string>,
	now: number,
): EntryDraft | undefined {
	const routed = routePlaybook(text);
	if (routed === undefined) return undefined;
	return targetEntry(routed, `This request reads as a ${routed.title}.`, skills, shown, now);
}

const PLAN = skill("plan", "Plan");

/**
 * The entry that opens a run in plan mode: the plan skill whatever the message asks, unless `shown` has it. Word
 * routing would open a playbook that changes code, which plan mode refuses, and the plan skill already reads the code.
 */
export function planModeEntry(skills: string, shown: ReadonlySet<string>, now: number): EntryDraft | undefined {
	return targetEntry(PLAN, "Plan mode is on.", skills, shown, now);
}

/** The entry that shows `target` whole after `reason`, or undefined when `shown` has it or its file is missing. */
function targetEntry(
	target: Target,
	reason: string,
	skills: string,
	shown: ReadonlySet<string>,
	now: number,
): EntryDraft | undefined {
	if (shown.has(target.file)) return undefined;
	const folder = target.source === "playbook" ? join(skills, "poteto-mode", "playbooks") : join(skills, target.file);
	const path = join(folder, target.source === "playbook" ? `${target.file}.md` : "SKILL.md");
	if (!existsSync(path)) return undefined;
	const body = readFileSync(path, "utf8").trim();
	const follow =
		target.source === "playbook"
			? `Follow poteto-mode's ${target.title} playbook below`
			: `Follow the ${target.file} skill below as its playbook`;
	const head = `[playbook] ${reason} ${follow} and work through its steps; say why when you skip one. Name a better-fitting playbook in one line if this one is wrong. Paths are relative to ${folder}.`;
	const content =
		body.length > MAX_PLAYBOOK_CHARS ? `${head}\nRead ${path} now, before the first edit.` : `${head}\n\n${body}`;
	const data: PlaybookData = { playbook: target.file, title: target.title };
	return { kind: PLAYBOOK_ENTRY, model: [{ role: "user", content, timestamp: now }], data };
}
