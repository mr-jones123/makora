import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentsDoc } from "../src/agents/docs.ts";
import { openApp } from "../src/app.ts";
import { INSTALL } from "../src/install.ts";
import { renderNotes } from "../src/notes.ts";
import { openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { discoverSkills } from "../src/skills.ts";

const context = BACKGROUND_CONTEXT;
const SKILL = join(INSTALL.skills, "project-notes");

/** A makora home holding `settings`. */
function home(settings: Record<string, unknown>): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "makora-notes-")));
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	return dir;
}

describe("the notes settings", () => {
	it("take the vault, folder and auto as written", () => {
		const notes = openApp(home({ notes: { vault: "/v", folder: "work notes", auto: false } }), true).settings.notes;
		assert.deepEqual(notes, { vault: "/v", folder: "work notes", auto: false });
	});

	it("fall back to memory's vault, the default folder and auto on", () => {
		const notes = openApp(home({ memory: { vault: "/wiki" } }), true).settings.notes;
		assert.deepEqual(notes, { vault: "/wiki", folder: "engineering notes", auto: true });
		assert.equal(openApp(home({}), true).settings.notes.vault, undefined);
	});

	it("drop a folder that is a path, or the folder /wiki owns", () => {
		const path = openApp(home({ notes: { vault: "/v", folder: "a/b" } }), true).settings.notes;
		assert.equal(path.folder, "engineering notes");
		const owned = openApp(home({ memory: { vault: "/v", folder: "kb" }, notes: { folder: "kb" } }), true).settings;
		assert.equal(owned.notes.folder, "engineering notes");
	});
});

describe("the notes section of the prompt", () => {
	const wiki = { vault: "/v", folder: "makora" };

	it("names the vault folder and the skill, and tells the model to write up finished work on its own", () => {
		const text = renderNotes({ vault: "/v", folder: "engineering notes", auto: true }, wiki.folder, "/skills")!;
		assert.ok(text.includes("/v/engineering notes/<Project>/"), text);
		assert.ok(text.includes("/skills/project-notes/SKILL.md"), text);
		assert.ok(text.includes("without being asked"), text);
		assert.ok(text.includes("/v/makora"), "it names the folder /wiki owns");
	});

	it("only says where notes go when auto is off, and is absent without a vault", () => {
		const off = renderNotes({ vault: "/v", folder: "engineering notes", auto: false }, wiki.folder, "/skills")!;
		assert.ok(off.includes("/v/engineering notes/<Project>/"), off);
		assert.ok(!off.includes("without being asked"), off);
		assert.equal(
			renderNotes({ vault: undefined, folder: "engineering notes", auto: true }, "makora", "/s"),
			undefined,
		);
	});

	it("reaches the model in a session whose settings name a vault", async () => {
		const dir = home({ notes: { vault: "/v" } });
		const repo = join(dir, "repo");
		mkdirSync(repo);
		writeFileSync(join(repo, "README.md"), "# demo\n");
		for (const args of [
			["init", "-q"],
			["add", "README.md"],
			["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"],
		]) {
			execFileSync("git", args, { cwd: repo });
		}
		const app = openApp(dir, true);
		const session = await openSession(app, createSession(app.paths.sessions, repo), {}, context);
		try {
			await (await session.submit(session.root, "hello there", context))?.wait(context);
			const system = (await session.root.entries({ order: "ascending" }, 50, undefined, context)).items
				.flatMap((entry) => entry.model ?? [])
				.find((message) => message.role === "system");
			assert.ok(
				JSON.stringify(system).includes("/v/engineering notes/<Project>/"),
				"the prompt has the notes section",
			);

			// A subagent is not told to write notes: its parent writes up the work it handed out.
			const cell = '```python\nawait spawn("reviewer", "review", mode="review")\nawait collect(["reviewer"])\n```';
			await (await session.submit(session.root, cell, context))?.wait(context);
			const reviewer = (await session.harness.snapshot(AgentsDoc, session.root.id, context))!.agents.reviewer!;
			const child = (await session.harness.conversation(reviewer.conversationId, context))!;
			const childSystem = (await child.entries({ order: "ascending" }, 50, undefined, context)).items
				.flatMap((entry) => entry.model ?? [])
				.find((message) => message.role === "system");
			assert.ok(childSystem !== undefined, "the child has a system prompt");
			assert.ok(
				!JSON.stringify(childSystem).includes("engineering notes"),
				"a subagent's prompt has no notes section",
			);
		} finally {
			await session.close();
		}
	});
});

describe("the bundled project-notes skill", () => {
	const render = (args: readonly string[]) =>
		spawnSync(process.execPath, [join(SKILL, "scripts", "render.mjs"), ...args], { encoding: "utf8" });

	it("is offered to the model by name, with both style references", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "makora-notes-skill-")));
		const skills = discoverSkills({ cwd: root, makoraHome: join(root, "home"), userHome: join(root, "user") });
		const skill = skills.find((each) => each.name === "project-notes");
		assert.equal(skill?.modelInvocable, true);
		for (const file of ["docs-style.md", "obsidian-style.md"]) {
			assert.ok(readFileSync(join(SKILL, "references", file), "utf8").length > 500, file);
		}
	});

	it("renders flowcharts, sequence and state diagrams to SVG with light and dark colors", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "makora-notes-render-")));
		const charts = {
			flow: "flowchart LR\n  A[Your message] --> B{Router}\n  B -->|bug| C[Bug fix playbook]\n",
			seq: "sequenceDiagram\n  participant U as You\n  U->>M: paste a path\n  M-->>U: image attached\n",
			state: "stateDiagram-v2\n  [*] --> running\n  running --> detached: 10 s\n  detached --> done\n",
		};
		for (const [name, text] of Object.entries(charts)) {
			writeFileSync(join(dir, `${name}.mmd`), text);
			const run = render([join(dir, `${name}.mmd`)]);
			assert.equal(run.status, 0, run.stderr);
			assert.equal(run.stdout.trim(), join(dir, `${name}.svg`));
			const svg = readFileSync(join(dir, `${name}.svg`), "utf8");
			assert.ok(svg.startsWith("<svg "), name);
			assert.ok(svg.includes("prefers-color-scheme: dark"), name);
			// The picture paints its own background: a viewer's page may be light while the system is dark.
			assert.ok(svg.includes("background: var(--pele-bg)"), name);
		}
		assert.ok(readFileSync(join(dir, "flow.svg"), "utf8").includes("Bug fix playbook"));
	});

	it("exits 1 with Pele's error for text that is no diagram, and 2 for a missing file", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "makora-notes-render-")));
		writeFileSync(join(dir, "bad.mmd"), "this is not a diagram\n");
		const bad = render([join(dir, "bad.mmd")]);
		assert.equal(bad.status, 1);
		assert.ok(bad.stderr.includes("Pele could not draw"), bad.stderr);
		assert.equal(render([join(dir, "missing.mmd")]).status, 2);
	});
});
