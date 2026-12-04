// Judging a finished child before its folder is deleted: the host-run checks, and the child's `finish(...)` claim
// compared with the files its work changed. The outcome is a `CheckReport` in the child's result.
import { existsSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { SecretMasker } from "../repl/secrets.ts";
import { describeCheck } from "./checks.ts";
import { runCommand } from "./command.ts";
import type { AgentCheck, AgentRecord, AgentWorktree, CheckReport, CheckResult, Verdict } from "./types.ts";

/** What the host judges a child by: the verdict it gave, and a signal that aborts the checks when the session closes. */
export type Judgement = { readonly verdict: Verdict | undefined; readonly signal: AbortSignal };

/** The files the child's work changed, as paths from the repository's top, or why the host cannot tell. */
export type Observed =
	| { readonly kind: "files"; readonly changed: readonly string[] }
	| { readonly kind: "unobservable"; readonly reason: string };

/** The most files an evidence line names. */
const LISTED_FILES = 12;
/** Lines and characters of a failed command's output an evidence line keeps. */
const TAIL_LINES = 12;
const TAIL_CHARS = 1500;

/**
 * Run `record`'s checks in its folder and compare its verdict with `observed`. A failed check is `checks_failed`;
 * without one, no verdict or nothing to compare is `unverified`, files the verdict claims but the work did not change
 * are `contradicted`, and anything else is `verified`.
 */
export async function judgeChild(record: AgentRecord, observed: Observed, judgement: Judgement): Promise<CheckReport> {
	const results: CheckResult[] = [];
	for (const check of record.checks ?? [])
		results.push(await runCheck(check, record.worktree, observed, judgement.signal));
	const checks = results.length === 0 ? {} : { checks: results };
	const comparison = compare(record.worktree, observed, judgement.verdict);
	if (results.some((result) => !result.passed)) return { outcome: "checks_failed", ...comparison.lists, ...checks };
	if (comparison.kind === "none") return { outcome: "unverified", reason: comparison.reason, ...checks };
	return {
		outcome: comparison.lists.unobserved === undefined ? "verified" : "contradicted",
		...comparison.lists,
		...checks,
	};
}

type Comparison =
	| { readonly kind: "none"; readonly reason: string; readonly lists: Record<string, never> }
	| { readonly kind: "compared"; readonly lists: { unobserved?: string[]; unreported?: string[] } };

function compare(worktree: AgentWorktree, observed: Observed, verdict: Verdict | undefined): Comparison {
	if (verdict === undefined) {
		return { kind: "none", reason: "it ended without calling finish(...)", lists: {} };
	}
	if (observed.kind === "unobservable") return { kind: "none", reason: observed.reason, lists: {} };
	const changed = new Set(observed.changed);
	const claimed = new Set(verdict.changedFiles.map((file) => claimedPath(worktree, file, changed)));
	const unobserved = [...claimed].filter((file) => !changed.has(file));
	const unreported = [...changed].filter((file) => !claimed.has(file));
	return {
		kind: "compared",
		lists: {
			...(unobserved.length === 0 ? {} : { unobserved }),
			...(unreported.length === 0 ? {} : { unreported }),
		},
	};
}

// A child names files as it sees them: from the repository's top, from its own folder, or as absolute paths.
function claimedPath(worktree: AgentWorktree, file: string, changed: ReadonlySet<string>): string {
	if (worktree.kind === "shared") return file;
	const fromTop = isAbsolute(file) ? relative(worktree.root, file) : join(file);
	if (changed.has(fromTop)) return fromTop;
	const fromFolder = relative(worktree.root, resolve(worktree.cwd, file));
	return changed.has(fromFolder) ? fromFolder : fromTop;
}

async function runCheck(
	check: AgentCheck,
	worktree: AgentWorktree,
	observed: Observed,
	signal: AbortSignal,
): Promise<CheckResult> {
	// A check's command and output reach the parent's model and the child's next input, so both are masked as in a cell.
	const masker = new SecretMasker();
	const name = masker.mask(describeCheck(check));
	const result = (passed: boolean, evidence: string): CheckResult => ({ check: name, passed, evidence });
	switch (check.kind) {
		case "run":
			return result(...(await runCommandCheck(check, worktree.cwd, signal)));
		case "files_exist": {
			const missing = check.paths.filter((path) => !existsSync(resolve(worktree.cwd, path)));
			return missing.length === 0 ? result(true, "all exist") : result(false, `missing: ${listed(missing)}`);
		}
		case "changed_files_within":
		case "no_new_dependencies": {
			if (observed.kind === "unobservable") return result(false, `cannot be checked: ${observed.reason}`);
			if (check.kind === "no_new_dependencies") {
				const manifests = observed.changed.filter((file) => MANIFEST.test(basename(file)));
				return manifests.length === 0
					? result(true, "no manifest changed")
					: result(false, `changed: ${listed(manifests)}`);
			}
			const patterns = check.globs.map(globPattern);
			const outside = observed.changed.filter((file) => !patterns.some((pattern) => pattern.test(file)));
			return outside.length === 0
				? result(true, `${observed.changed.length} files, all within`)
				: result(false, `outside: ${listed(outside)}`);
		}
	}
}

async function runCommandCheck(
	check: Extract<AgentCheck, { kind: "run" }>,
	cwd: string,
	signal: AbortSignal,
): Promise<[boolean, string]> {
	const { expect } = check;
	const search = expect.kind === "stdout_contains" ? new StreamSearch(expect.text) : undefined;
	const outcome = await runCommand(check.command, cwd, check.timeoutSeconds * 1000, signal, (text) =>
		search?.add(text),
	);
	switch (outcome.kind) {
		case "killed":
			return [false, outcome.why === "timeout" ? `timed out after ${check.timeoutSeconds}s` : "interrupted"];
		case "unstarted":
			return [false, `could not start: ${outcome.error}`];
		case "exited": {
			const code = outcome.code === null ? "no exit code" : `exit ${outcome.code}`;
			const passed =
				expect.kind === "exit"
					? outcome.code === expect.code
					: expect.kind === "fail"
						? outcome.code !== 0
						: search?.found === true;
			if (passed) return [true, code];
			const why =
				expect.kind === "exit"
					? `${code}, expected ${expect.code}`
					: expect.kind === "fail"
						? `${code}, expected a failure`
						: `${code}; stdout lacks ${JSON.stringify(expect.text)}`;
			// Masked before the tail is cut, so a cut never leaves part of a key unmasked.
			return [false, `${why}; last output:\n${tail(new SecretMasker().mask(outcome.output))}`];
		}
	}
}

/** Whether a text appears in a stream that comes in pieces, also across two pieces. */
class StreamSearch {
	readonly #text: string;
	#carry = "";
	found = false;

	constructor(text: string) {
		this.#text = text;
	}

	add(piece: string): void {
		if (this.found) return;
		const seen = this.#carry + piece;
		this.found = seen.includes(this.#text);
		this.#carry = seen.slice(Math.max(0, seen.length - this.#text.length + 1));
	}
}

function tail(output: string): string {
	return output.trimEnd().split("\n").slice(-TAIL_LINES).join("\n").slice(-TAIL_CHARS);
}

function listed(files: readonly string[]): string {
	const more = files.length > LISTED_FILES ? ` and ${files.length - LISTED_FILES} more` : "";
	return `${files.slice(0, LISTED_FILES).join(", ")}${more}`;
}

// Files that declare or pin a project's dependencies, by name, in the ecosystems makora's users work in.
const MANIFEST =
	/^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.jsonc?|deno\.lock|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile|Pipfile\.lock|setup\.py|setup\.cfg|requirements[\w.-]*\.txt|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile|Gemfile\.lock|composer\.json|composer\.lock|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|Package\.swift|Package\.resolved|mix\.exs|mix\.lock|pubspec\.ya?ml|pubspec\.lock|Podfile|Podfile\.lock)$/;

/** A glob over paths from the repository's top: `**` crosses folders, `*` and `?` stay in one; `dir/` is all below it. */
function globPattern(glob: string): RegExp {
	const body = glob.endsWith("/") ? `${glob}**` : glob;
	let pattern = "";
	for (let i = 0; i < body.length; i++) {
		const char = body[i]!;
		if (char === "*" && body[i + 1] === "*") {
			const slash = body[i + 2] === "/";
			pattern += slash ? "(?:.*/)?" : ".*";
			i += slash ? 2 : 1;
		} else if (char === "*") pattern += "[^/]*";
		else if (char === "?") pattern += "[^/]";
		else pattern += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
	}
	return new RegExp(`^${pattern}$`);
}
