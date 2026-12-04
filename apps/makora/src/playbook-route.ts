// The playbook router: a message the user sends that asks for engineering work opens its run with the poteto-mode
// playbook that fits it, whole, before the first edit. A port of Ultron's playbook routing (MIT): a model followed a
// playbook it was shown before acting, and not one it was only pointed at.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EntryDraft } from "@earendil-works/pi-durable";

/** The entry kind of a routed playbook in a transcript. */
export const PLAYBOOK_ENTRY = "makora.playbook";

/** What a playbook entry keeps: the playbook's file stem and title. */
export type PlaybookData = { readonly playbook: string; readonly title: string };

/** (playbook file stem, title, request pattern), first match wins. Ultron's routes, for the playbooks makora ships. */
const ROUTES: readonly (readonly [string, string, RegExp])[] = [
	[
		"babysit",
		"Babysit",
		/\b(babysit|get (this|the) pr green|fix ci|address review comments?|resolve review threads?)\b/i,
	],
	["shipping", "Shipping", /\b(land|merge|ship) (the|this) stack\b/i],
	["opening-a-pr", "Opening a PR", /\b((open|create|submit|file) (a |the )?(pr|pull request)|gh pr create)\b/i],
	["worktree-cleanup", "Worktree cleanup", /\b((clean ?up|prune|remove) (old |stale |merged )?worktrees?)\b/i],
	[
		"authoring-a-skill",
		"Authoring a skill",
		/\b((write|create|edit|author|update) (a |the )?(new )?(skill|SKILL\.md))\b/i,
	],
	["eval", "Eval", /\b(run an? eval|eval(uate)? (this|the) (skill|prompt|change))\b/i],
	[
		"runtime-forensics",
		"Runtime forensics",
		/\b(memory leak|idle spin|cpu spike|deadlock|hang(s|ing)? indefinitely)\b/i,
	],
	["trace-forensics", "Trace forensics", /\b(flamegraph|heap snapshot|cpu profile|perf trace)\b/i],
	["prototype", "Prototype", /\b(prototype|quick spike|throwaway sketch)\b/i],
	["multi-phase-plan", "Multi-phase plan", /\b(multi-?phase plan|stacked prs?|migration plan)\b/i],
	[
		"bug-fix",
		"Bug fix",
		/\b(fix(es)?|bug|broken|crash(es|ing)?|regression|fails?|failing|doesn'?t work|not working|wrong)\b/i,
	],
	["perf-issue", "Perf issue", /\b(slow(er|ness)?|perf(ormance)?|latency|speed (it )?up|faster)\b/i],
	[
		"refactoring",
		"Refactoring",
		/\b(refactor\w*|rename\w*|extract|inline|restructure|reorgani[sz]e|clean ?up|split (up )?|move \w+ (to|into))\b/i,
	],
	[
		"feature",
		"Feature",
		/\b(add|implement|build|support|introduce|create|make it|integrate|new (option|flag|command|endpoint|page)|i (want|need) (a|an|it to|makora to|this to|the \w+ to))\b/i,
	],
	[
		"investigation",
		"Investigation",
		/\b(how (does|do|is)|why (does|do|is)|investigate|explain|are we sure|check|compare|measure|audit|analy[sz]e|look (at|into)|find out|what (can|else|do|does|is|are)|want to (know|understand))\b/i,
	],
];

// The playbooks that change code: a question opens none of them, and falls to Investigation.
const CHANGES_CODE = new Set([
	"babysit",
	"shipping",
	"opening-a-pr",
	"worktree-cleanup",
	"authoring-a-skill",
	"prototype",
	"multi-phase-plan",
	"bug-fix",
	"refactoring",
	"feature",
]);
const INVESTIGATION = { file: "investigation", title: "Investigation" } as const;
// A long message is mostly pasted material whose words are not the user's: the request stands before or after it.
const EDGE_WORDS = 40;
const QUESTION =
	/^(so |i see,? |and |but |also |ok(ay)?,? )*(what'?s?|why|how|is|are|was|were|does|did|which|where|who|when|do (we|you|i|they))\b/i;
const STATUS = /^(so |i see,? |and |but |also |ok(ay)?,? )*(did|is|are|was|were|has|have)\b/i;
// "lets add a flag?" and "fix the parser, and what broke it?" ask for the change.
const REQUEST =
	/^(ok(ay)?,? |so |and |also |yes,? )*(lets|let's|please|fix|add|implement|build|make|create|rename|refactor|clean ?up|prune|babysit|open|ship|land|prototype|eval(uate)?|investigate|debug|trace|i (want|need) (a|an|it to|makora to|this to|the \w+ to))\b/i;
// "how do I fix the failing test" asks for the fix.
const FIX = /\b(fix|repair|solve)\b/i;
// A document to write is not a feature to build.
const DOCUMENT = /\b(write-?up|slides?|decision matrix|presentation|pdf|diagram)\b/i;

/** The playbook (file stem, title) for a message the user sends, or undefined when it asks for none. */
export function routePlaybook(text: string): { readonly file: string; readonly title: string } | undefined {
	const words = text.split(/\s+/).filter((word) => word !== "");
	if (text.trimStart().startsWith("/") || words.length < 2) return undefined;
	const read = edgeWindow(words);
	const request = REQUEST.test(read);
	if (words.length < 5 && !request) return undefined;
	const question = !request && readsAsQuestion(read);
	const found = ROUTES.find(([file, , pattern]) => allowed(file, question, read) && pattern.test(read));
	if (found !== undefined) return { file: found[0], title: found[1] };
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
 * The entry that opens the run of `text` with its playbook from `playbooks` (poteto-mode's folder), unless `shown`
 * has it (shown since the last compaction) or there is none.
 */
export function playbookEntry(
	text: string,
	playbooks: string,
	shown: ReadonlySet<string>,
	now: number,
): EntryDraft | undefined {
	const routed = routePlaybook(text);
	if (routed === undefined || shown.has(routed.file)) return undefined;
	const path = join(playbooks, `${routed.file}.md`);
	if (!existsSync(path)) return undefined;
	const body = readFileSync(path, "utf8").trim();
	const head = `[playbook] This request reads as a ${routed.title}. Follow poteto-mode's ${routed.title} playbook below and work through its steps; say why when you skip one. Name a better-fitting playbook in one line if this one is wrong. Paths are relative to ${playbooks}.`;
	const content =
		body.length > MAX_PLAYBOOK_CHARS ? `${head}\nRead ${path} now, before the first edit.` : `${head}\n\n${body}`;
	const data: PlaybookData = { playbook: routed.file, title: routed.title };
	return { kind: PLAYBOOK_ENTRY, model: [{ role: "user", content, timestamp: now }], data };
}
