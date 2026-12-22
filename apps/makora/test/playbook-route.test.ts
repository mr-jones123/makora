import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { INSTALL } from "../src/install.ts";
import {
	PLAYBOOK_ENTRY,
	type PlaybookData,
	planModeEntry,
	playbookEntry,
	routePlaybook,
} from "../src/playbook-route.ts";
import { PlanModeDoc } from "../src/repl/plan-mode.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { discoverSkills, renderSkillIndex } from "../src/skills.ts";
import { writeSettings } from "./fixtures/settings.ts";

const context = BACKGROUND_CONTEXT;
const route = (text: string) => routePlaybook(text)?.file;

describe("routing a message to a playbook", () => {
	it("picks the first route the request matches", () => {
		assert.equal(route("the parser crashes on an empty file, fix it"), "bug-fix");
		assert.equal(route("add a --json flag to makora usage please"), "feature");
		assert.equal(route("refactor the anchor into smaller modules"), "refactoring");
		assert.equal(route("open a pr for this branch now"), "opening-a-pr");
		assert.equal(route("babysit the PR until it is green"), "babysit");
		assert.equal(route("the dashboard got slow after the last change"), "perf-issue");
	});

	it("sends a question to Investigation, never to a playbook that changes code", () => {
		assert.equal(route("why does the anchor keep its slot after a retry?"), "investigation");
		assert.equal(route("how does recall pick its claims"), "investigation");
		assert.equal(route("is the bug fixed on main?"), "investigation");
		assert.equal(route("how do I fix the failing test"), "bug-fix", "a question about a fix asks for the fix");
		assert.equal(route("lets add a flag for this?"), "feature", "an opening request wins over the question mark");
	});

	it("reads none for a command, a short remark, or a document to write", () => {
		assert.equal(route("/skill:how anchor"), undefined);
		assert.equal(route("thanks"), undefined);
		assert.equal(route("looks good"), undefined);
		assert.notEqual(route("make it a slides deck for the team about the release"), "feature");
	});

	// Each new route next to the messages that must keep their old route, or none.
	const LABELED: readonly (readonly [string, string | undefined])[] = [
		["formally verify the cell delivery", "verify-rules"],
		["write a TLA+ model of the job queue", "verify-rules"],
		["model check the lock path for races", "verify-rules"],
		["prove that the retry path holds its invariant", "verify-rules"],
		["check every interleaving of the two writers", "verify-rules"],
		["hillclimb the build time for the monorepo", "hillclimb"],
		["get the test suite under 60 seconds", "hillclimb"],
		["make startup 40% faster than it is now", "hillclimb"],
		["keep improving the bundle size until it stops moving", "hillclimb"],
		["pick up where the last session left off", "session-pickup"],
		["take over the work from the other agent", "session-pickup"],
		["pause safely here, I need to go", "pause-safely"],
		["stop here so I can resume tomorrow", "pause-safely"],
		["fix the tests and don't stop until they pass", "autonomous-run"],
		["run the migration autonomously overnight", "autonomous-run"],
		["keep going", undefined],
		["going to bed, keep going on the fix", "bug-fix"],
		["the dashboard got slow after the last change", "perf-issue"],
		["make the build faster please", "perf-issue"],
		["the parser crashes on an empty file, fix it", "bug-fix"],
		["verify the fix landed on main", "bug-fix"],
		["add a --json flag to makora usage please", "feature"],
		["how does the lock path work?", "investigation"],
		["can you formally verify this?", "verify-rules"],
		["is the session resumed after a crash?", "investigation"],
		["plan this change with me before you code", "plan"],
		["let's design the retention policy", "plan"],
		["think through the migration with me", "plan"],
		["write a plan for plan mode", "plan"],
		["write the readme for this project", "technical-docs"],
		["rewrite our docs so an agent cannot miss the limits", "technical-docs"],
		["draft a design doc for the retention policy", "technical-docs"],
		["document this feature in the docs", "technical-docs"],
		["review the readme for mistakes", "review"],
		["code review the changes on this branch", "review"],
		["review my pull request", "review"],
		["save this to my notes", "project-notes"],
		["write this up as an obsidian note", "project-notes"],
	];

	it("routes each labeled message to its playbook, and keeps the old routes", () => {
		const wrong = LABELED.filter(([text, file]) => route(text) !== file).map(
			([text, file]) => `${JSON.stringify(text)}: wanted ${file}, got ${route(text)}`,
		);
		assert.deepEqual(wrong, []);
	});

	it("opens a skill route with the skill, named by its path when it is too long to add whole", () => {
		const entry = playbookEntry("write a TLA+ model of the job queue", INSTALL.skills, new Set(), 1)!;
		assert.deepEqual(entry.data, { playbook: "verify-rules", title: "Formal verification" });
		const text = (entry.model![0] as { content: string }).content;
		assert.match(text, /Follow the verify-rules skill below as its playbook/);
		assert.match(text, /Read .*\/verify-rules\/SKILL\.md now, before the first edit\./);
		const climb = playbookEntry("hillclimb the build time for the monorepo", INSTALL.skills, new Set(), 1)!;
		assert.match((climb.model![0] as { content: string }).content, /### Hillclimb/);
	});

	it("reads only the edges of a long message, where the request stands", () => {
		const paste = Array.from({ length: 200 }, () => "the build fails with a crash").join(" ");
		assert.equal(route(`summarize this log for me:\n${paste}\nwhat does it say overall?`), "investigation");
		assert.equal(route(`please add retries to the uploader. ${"word ".repeat(200)} thanks`), "feature");
	});

	it("opens the run with the playbook whole, once per context", () => {
		const entry = playbookEntry("the parser crashes on an empty file, fix it", INSTALL.skills, new Set(), 1)!;
		assert.equal(entry.kind, PLAYBOOK_ENTRY);
		assert.deepEqual(entry.data, { playbook: "bug-fix", title: "Bug fix" });
		const text = (entry.model![0] as { content: string }).content;
		assert.match(text, /^\[playbook\] This request reads as a Bug fix\. Follow poteto-mode's Bug fix playbook/);
		assert.match(text, /### Bug fix/);
		assert.equal(
			playbookEntry("fix the crash in the parser please", INSTALL.skills, new Set(["bug-fix"]), 1),
			undefined,
		);
	});
});

describe("the plan mode entry", () => {
	it("opens the plan skill once per context", () => {
		const entry = planModeEntry(INSTALL.skills, new Set(), 1)!;
		assert.deepEqual(entry.data, { playbook: "plan", title: "Plan" });
		const text = (entry.model![0] as { content: string }).content;
		assert.match(text, /^\[playbook\] Plan mode is on\. Follow the plan skill below as its playbook/);
		assert.equal(planModeEntry(INSTALL.skills, new Set(["plan"]), 1), undefined);
	});

	it("embeds the plan skill whole, with its review-subagent and job guidance", () => {
		const text = (planModeEntry(INSTALL.skills, new Set(), 1)!.model![0] as { content: string }).content;
		assert.match(text, /## Fan out the research/);
		assert.match(text, /mode="review"/);
		assert.match(text, /yield_after/);
	});
});

describe("the index of makora's own skills", () => {
	it("lists the bundled skills the model is not offered by name, and none of the user's", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-index-")));
		const user = join(root, "user", ".agents", "skills", "mine");
		mkdirSync(user, { recursive: true });
		writeFileSync(
			join(user, "SKILL.md"),
			"---\nname: mine\ndescription: Mine. More.\ndisable-model-invocation: true\n---\nx\n",
		);
		const skills = discoverSkills({ cwd: root, makoraHome: join(root, "home"), userHome: join(root, "user") });
		const index = renderSkillIndex(skills, INSTALL.skills)!;
		rmSync(root, { recursive: true, force: true });
		assert.match(index, /^Makora's own skills in .*Use them on your own/);
		assert.match(index, /\n- how: /);
		assert.match(index, /\npstack principles \(principle-<name>\/SKILL\.md\): .*prove-it-works/);
		assert.doesNotMatch(index, /- mine:/);
		assert.doesNotMatch(index, /- principle-/);
		for (const line of index.split("\n").filter((each) => each.startsWith("- "))) {
			assert.ok(line.length <= 2 + 64 + 2 + 80, line);
		}
	});
});

describe("the router in a session", () => {
	it("places the playbook before the message once per context, and none with skills.playbooks off", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-router-")));
		const repo = join(root, "repo");
		mkdirSync(repo);
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeSettings(join(root, "home"));
		const app = openApp(join(root, "home"), true);
		const session = await openSession(app, createSession(app.paths.sessions, repo), {}, context);
		for (const text of ["the parser crashes on an empty file, fix it", "the parser still crashes, fix it again"]) {
			await (await session.submit(session.root, text, context))?.wait(context);
		}
		const kinds = (await session.root.entries({ order: "ascending" }, 50, undefined, context)).items;
		const at = kinds.findIndex((entry) => entry.kind === PLAYBOOK_ENTRY);
		assert.equal(kinds[at + 1]?.kind, "pi.user");
		assert.deepEqual(
			kinds.filter((entry) => entry.kind === PLAYBOOK_ENTRY).map((entry) => (entry.data as PlaybookData).playbook),
			["bug-fix"],
		);
		await session.close();
		writeSettings(app.paths.home, { skills: { playbooks: false } });
		const quiet = openApp(app.paths.home, true);
		const off = await openSession(quiet, createSession(quiet.paths.sessions, repo), {}, context);
		await (await off.submit(off.root, "the parser crashes on an empty file, fix it", context))?.wait(context);
		const entries = (await off.root.entries({}, 50, undefined, context)).items;
		assert.equal(entries.filter((entry) => entry.kind === PLAYBOOK_ENTRY).length, 0);
		await off.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("opens the plan skill in plan mode, where a request for a feature would open Feature", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-router-")));
		writeSettings(join(root, "home"));
		const app = openApp(join(root, "home"), true);
		const session = await openSession(app, createSession(app.paths.sessions, root), {}, context);
		await session.harness.commit(async (tx) => {
			(await tx.doc(PlanModeDoc, session.root.id)).on = true;
		}, context);
		for (const text of ["i want a --json flag on makora usage", "how does the usage report read its numbers?"]) {
			await (await session.submit(session.root, text, context))?.wait(context);
		}
		const entries = (await session.root.entries({ order: "ascending" }, 50, undefined, context)).items;
		assert.deepEqual(
			entries.filter((entry) => entry.kind === PLAYBOOK_ENTRY).map((entry) => (entry.data as PlaybookData).playbook),
			["plan"],
		);
		await session.close();
		rmSync(root, { recursive: true, force: true });
	});
});
