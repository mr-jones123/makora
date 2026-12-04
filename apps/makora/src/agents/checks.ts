// The checks a parent asks the host to run when a child ends, given in `spawn(..., checks=[...])`: their schema, which
// spawn's parameters use to refuse a malformed one, and naming each in a result.
import { arr, int, lit, num, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { AgentCheck } from "./types.ts";

const DEFAULT_TIMEOUT_SECONDS = 120;

/** A string with something in it. */
export const filled = () => str({ pattern: "\\S" });

// Closed objects, so a typo such as `timeout_ms` is refused instead of ignored: the host runs these as shell commands.
const CheckSchema = union([
	obj({
		run: filled(),
		expect: opt(union([lit("fail"), obj({ exit: int() }), obj({ stdout_contains: filled() })])),
		timeout_s: opt(num({ exclusiveMinimum: 0, maximum: 3600 })),
	}),
	obj({ changed_files_within: arr(filled(), { minItems: 1 }) }),
	obj({ no_new_dependencies: lit(true) }),
	obj({ files_exist: arr(filled(), { minItems: 1 }) }),
]);

/** The `checks` parameter of `spawn`: at most 16 checks. */
export const ChecksSchema = arr(CheckSchema, {
	maxItems: 16,
	description:
		'The host runs these when the child ends: {"run": cmd, "expect": {"exit": 0} | {"stdout_contains": s} | "fail", "timeout_s": 120}, {"changed_files_within": [globs]}, {"no_new_dependencies": true}, {"files_exist": [paths]}',
});

/**
 * The checks `spawn` was given, in the form the record keeps. A file a check names must lie inside the child's folder:
 * an absolute path or one climbing out names someone else's file.
 */
export function parseChecks(given: Static<typeof ChecksSchema>): AgentCheck[] {
	return given.map((check): AgentCheck => {
		if ("run" in check) {
			const { expect } = check;
			return {
				kind: "run",
				command: check.run,
				expect:
					expect === undefined
						? { kind: "exit", code: 0 }
						: expect === "fail"
							? { kind: "fail" }
							: "exit" in expect
								? { kind: "exit", code: expect.exit }
								: { kind: "stdout_contains", text: expect.stdout_contains },
				timeoutSeconds: check.timeout_s ?? DEFAULT_TIMEOUT_SECONDS,
			};
		}
		if ("changed_files_within" in check) return { kind: "changed_files_within", globs: check.changed_files_within };
		if ("files_exist" in check) {
			const outside = check.files_exist.find((path) => path.startsWith("/") || path.split("/").includes(".."));
			if (outside !== undefined)
				throw new Error(`files_exist names ${JSON.stringify(outside)}: use paths inside the worktree`);
			return { kind: "files_exist", paths: check.files_exist };
		}
		return { kind: "no_new_dependencies" };
	});
}

/** One line naming `check` in a result. */
export function describeCheck(check: AgentCheck): string {
	switch (check.kind) {
		case "run": {
			const expect =
				check.expect.kind === "exit"
					? `exit ${check.expect.code}`
					: check.expect.kind === "fail"
						? "fails"
						: `stdout contains ${JSON.stringify(check.expect.text)}`;
			return `run \`${check.command}\` (expect ${expect})`;
		}
		case "changed_files_within":
			return `changed_files_within ${check.globs.join(", ")}`;
		case "no_new_dependencies":
			return "no_new_dependencies";
		case "files_exist":
			return `files_exist ${check.paths.join(", ")}`;
	}
}
