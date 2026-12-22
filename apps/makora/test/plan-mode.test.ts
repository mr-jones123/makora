import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { PlanGuard, planDir, planSectionText } from "../src/repl/plan-mode.ts";

/** A temp makora home, the repository a cell runs in, and the folder the session's plan goes to. */
function plans(): { readonly home: string; readonly sessionId: string; readonly dir: string; readonly repo: string } {
	const home = mkdtempSync(join(tmpdir(), "makora-plan-"));
	const sessionId = "0199c0de-0000-7000-8000-000000000001";
	return { home, sessionId, dir: planDir(home, sessionId), repo: join(dirname(home), "repo") };
}

describe("plan mode", () => {
	it("puts a session's plan under `<home>/plans/<sessionId>`", () => {
		const where = plans();
		assert.equal(where.dir, join(where.home, "plans", where.sessionId));
		assert.equal(
			planSectionText(where.dir),
			`Plan mode is on. Do not change code: the only file you may write is a plan under ${where.dir}. Review subagents and jobs are allowed: \`await spawn(name, brief, mode="review")\` runs a child in its own checkout at HEAD, and \`await bash("...", yield_after=10)\` starts a job read with \`await r.job.result()\`. Write the plan as markdown with a heading per step, the tradeoffs you rejected, and mermaid fenced blocks for flows. When the plan is ready, call \`plan_ready(path)\` and end your turn; the user approves it in a review screen.`,
		);
	});

	it("refuses a write or edit outside the plan's folder, naming the folder and the path", () => {
		const where = plans();
		const guard = new PlanGuard({ on: true, dir: where.dir, cwd: where.repo });
		const outside = join(where.repo, "app.py");
		assert.deepEqual(guard.check("write", { path: outside, content: "x = 1\n" }), {
			kind: "refused",
			message: `plan mode: write the plan under ${where.dir}, not the code (write ${outside} was refused)`,
		});
		assert.equal(guard.check("edit", { path: outside, edits: [] }).kind, "refused");
		// A relative path resolves against the cell's folder, not the host's.
		assert.equal(guard.check("write", { path: "app.py" }).kind, "refused");
		// A sibling whose name starts with the folder's name is not inside it.
		assert.equal(guard.check("write", { path: `${where.dir}-other/plan.md` }).kind, "refused");
	});

	it("lets a write inside the plan's folder, and every call that is not a write or an edit, run", () => {
		const where = plans();
		const guard = new PlanGuard({ on: true, dir: where.dir, cwd: where.repo });
		assert.deepEqual(guard.check("write", { path: join(where.dir, "plan.md"), content: "# Plan\n" }), {
			kind: "run",
		});
		assert.deepEqual(guard.check("edit", { path: join(where.dir, "plan.md"), edits: [] }), { kind: "run" });
		assert.deepEqual(guard.check("read", { path: join(where.repo, "app.py") }), { kind: "run" });
		assert.deepEqual(guard.check("bash", { command: "echo hi" }), { kind: "run" });
	});

	it("lets everything through while the mode is off", () => {
		const where = plans();
		const guard = new PlanGuard({ on: false, dir: where.dir, cwd: where.repo });
		assert.deepEqual(guard.check("write", { path: join(where.repo, "app.py"), content: "x = 1\n" }), {
			kind: "run",
		});
	});
});
