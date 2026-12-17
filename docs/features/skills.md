# Skills

Skills are folders with a `SKILL.md`: a name, a description, and instructions. The model sees the names and
descriptions of model-invocable skills and reads a skill's file when a task matches. You run any skill with
`/skill:<name> [args]`. Pipeline internals: [architecture/skills-pipeline.md](../architecture/skills-pipeline.md).

## Bundled skills

Makora ships 71 skills in `apps/makora/skills`, generated from pinned upstream sources:

| Group | Skills | Source |
| --- | --- | --- |
| pstack | `poteto-mode` and its playbooks, `how`, `why`, `interrogate`, `swarm`, `arena`, `architect`, `figure-it-out`, `show-me-your-work`, `teach`, `technical-writing`, … and 24 `principle-*` skills | `cursor/plugins` (pstack) |
| Companions | `deslop`, `control-cli`, `control-ui`, `verify-this` | `cursor/plugins` (cursor-team-kit) |
| no-mistakes | `no-mistakes` | `kunchenguid/no-mistakes` |
| Makora overlays | `makora-adapter` (maps Cursor terms to makora), `create-skill`, `plan`, `review`, `technical-docs`, `verify-rules`, `session-quiz` (what `/quiz` runs; [quiz.md](quiz.md)), `stitch-fuzz` (fuzzing with STITCH++), `project-notes` ([below](#project-notes)) | `apps/makora/skills-src` |

Most pstack skills are user-invoked only (`disable-model-invocation: true`): the model is not offered them by name.
It still uses them, in two ways ported from Ultron (MIT):

- **The index.** The prompt lists each of makora's own skills the model is not offered by name, one line with the
  first sentence of its description, under "Use them on your own: when a task fits one, read it and follow it without
  being asked, and say which in one line". The `principle-*` skills are one list of names. Skills in your own folders
  (`~/.agents/skills`, `.agents/skills`, `~/.makora/skills`) are not indexed: they are offered as their frontmatter says.
  `skills.proactive: false` leaves the index out.
- **The playbook router.** A message you send that asks for engineering work opens its run with the poteto-mode
  playbook that fits it, whole: keyword routes over your message pick Bug fix, Feature, Refactoring, Investigation,
  Opening a PR, Babysit, Hillclimb, Session pickup, Pause safely, Autonomous run and others (first match wins). A
  request to formally verify (TLA+, model check, prove an invariant) opens the `verify-rules` skill the same way, one
  to write or rewrite a README, `docs/` or a design note opens `technical-docs`, one to review code, a diff, a pull
  request or a document opens `review`, and "write this up" or "save this to my notes" opens `project-notes`. A
  question never opens a playbook that changes code; it falls to
  Investigation. Of a long message only the first and last 40 words are read, where the request stands, not the paste.
  A playbook is shown once per context, stored before your message (the TUI shows `playbook · Bug fix`), and never
  copied into memory. `skills.playbooks: false` turns it off. In plan mode (`/plan`) every run opens with the `plan`
  skill instead, whatever the words ([plan.md](plan.md)).

The slash menu lists no skills. `/skill:<name> [args]` typed in full still runs one by hand.

The sync extends the verify step of the bug-fix and feature playbooks: a change to a state machine, a retry or lock
path, a race or a stateful API gets a TLA+ model checked failing then passing (`create-formal-verification-skill`),
and a change to code that parses or transforms input gets a STITCH++ run (`stitch-fuzz`), each crash a failing test
before its fix. A repin fails the sync when upstream reworded the sentence the addition follows.

pstack was written for Cursor. Each pstack skill that uses a Cursor term starts with a line pointing to
`makora-adapter`, which maps those terms to what makora has today: the `python` tool and its helpers (`await
read(...)`, `write`, `edit`, `bash`, with `rg` through `bash` for searching); questions asked in plain text; and
subagents. A `Task` becomes `await spawn(name, brief, mode=...)` in a cell: a seat that writes code is a `write` child,
and a read-only, review or verification seat is a `review` child. A cloud agent becomes a `write` child on its own
branch, `run_in_background` becomes spawning and then `wait_agents`, and `resume` becomes `await send(name, text)`.
A model slug in a pstack skill becomes the role's tier (see below). Steps that need something makora lacks are skipped
with a `Skipped in Makora:` line. The adapter changes in the same PR as the makora API it maps to
([subagents.md](subagents.md)).

## Project notes

`project-notes` writes up a piece of work twice: technical docs in the project's `docs/`, and a simpler note in your
Obsidian vault. The model reads it when you ask ("write this up", "save it to my notes", `/skill:project-notes`), and,
with `notes.auto` on, at the end of work that changed behaviour, fixed a bug or measured something, once the work is
verified.

| Write-up | Where | Style |
| --- | --- | --- |
| Reference docs, research notes, results, invalidated runs | the project's `docs/` | `references/docs-style.md`: exact values, what a feature does not prove, counts with denominators, evidence by file and line, a limits section |
| Work logs, debugging stories, decisions, concept notes | `<notes.vault>/<notes.folder>/<Project>/` | `references/obsidian-style.md`: the same facts in short sentences, at most five bullets a list, one diagram, a link to the doc |

The note's diagram is Mermaid text rendered to SVG by `scripts/render.mjs` with a Pele 1.13.0 build that ships in the
skill (214 KB, MIT; flowcharts, sequence and state diagrams). It needs no install and no network. The `.mmd` file is
kept beside the `.svg` in the project folder's `assets/`. Text that is no supported diagram exits 1 with Pele's error;
no other renderer is tried. In `docs/` a diagram stays a `mermaid` code block.

What it does not do:

- It writes nothing without a vault: with neither `notes.vault` nor `memory.vault` set, the prompt has no notes
  section, and the skill asks where the vault is when you run it.
- It never writes into `memory.folder` (default `makora`), which `/wiki` owns. A `notes.folder` equal to it is
  ignored and the default `engineering notes` is used.
- A subagent's prompt has no notes section: the parent writes up the work it handed out.
- Makora does not check what the model wrote against the two style files. They are instructions, not a gate.

Settings: `notes.vault`, `notes.folder`, `notes.auto` ([configuration](../reference/configuration.md)).

## pstack model roles

pstack names a model per role: a fast code model for feature work, bug fixes and swarm workers, a judgment model for
prose, synthesis and the hardest tasks, and both for the panels of `arena`, `architect` and `interrogate`. Makora keeps
two tiers, `code` and `judge`, each a model and a thinking level, and maps every role to `code`, `judge` or `session`
(the spawning conversation's model). With nothing set, both tiers are the session model, so every seat runs on one
model as before.

`/pstack` opens the picker; `/skill:setup-pstack` opens it too, because that skill would write a Cursor rule makora
never reads. Choices are saved in `~/.makora/settings.json` under `pstack`
([reference/configuration.md](../reference/configuration.md#settingsjson-fields)) and apply to the next spawn.

The picker at 90 columns, after the judge tier, a role, a panel seat and the budget were changed:

```text
╭─ pstack models ──────────────────────────────────────── budget: unlimited (max) ─╮
│  MODELS                                                                          │
│ ▌ code    session model                                                          │
│   judge   faux/faux-2                       thinking high · clamped from max     │
│                                                                                  │
│  ROLES                                      runs on                              │
│   feature, refactoring                      code                                 │
│   bug-fix                                   judge                                │
│   perf-issue                                code                                 │
│   hillclimb                                 code                                 │
│   judgment and prose                        judge                                │
│   hardest tasks                             judge                                │
│   how explorer                              code                                 │
│   how explainer                             judge                                │
│   why investigators                         code                                 │
│   why synthesizer                           judge                                │
│   reflect tooling                           code                                 │
│   reflect judgment, divergent, synthesizer  judge                                │
│   arena runners                             judge + code + judge                 │
│   arena cross-judge pool                    judge + code                         │
│   swarm workers                             code                                 │
│   architect runners                         judge + code                         │
│   interrogate reviewers                     judge + code                         │
│                                                                                  │
│ ↑↓ select · enter change · b budget · r reset defaults · esc save and close      │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

- **Enter on a tier** lists the session model and the models you have credentials for, then the model's thinking
  levels when it thinks (cancelling that question keeps the budget's level).
- **Enter on a role** cycles it through `code`, `judge` and `session`. On a panel role it edits the seats: ←/→ pick a
  seat, Enter cycles it, `a` adds one, `x` removes one (a panel keeps at least one), Esc finishes. Each seat is one
  subagent, so the seat count is the panel's size.
- **`b`** picks the budget: `unlimited` (max), `large` (xhigh), `medium` (high) or `small` (medium). It sets both
  tiers' thinking level, clamped to the highest level each model supports below it; the tier row shows `clamped from
  <level>` when it was.
- **`r`** resets everything to the defaults after a confirmation. **Esc** saves and closes. On a short terminal the
  list scrolls with `↑ N more` / `↓ N more`.

When `poteto-mode` is among the skills, the prompt carries one line per tier with its roles and one for the panels,
for example ``- `model="code"`: feature, refactoring; bug-fix; …``. The adapter tells pstack skills to pass that
`model=` to `spawn`, one child per panel seat. When both tiers are one model (the default) the prompt says so, and the
model reports panel seats as one model, not as multi-model evidence. In print mode no picker can open, so the adapter
has the model explain the `pstack` block of `settings.json` instead.

The `no-mistakes` binary is not bundled; install it separately ([getting-started.md](../getting-started.md)).

## Where skills are found

In this order:

1. Bundled: `apps/makora/skills`
2. `~/.makora/skills`
3. `<project>/.makora/skills`
4. `~/.agents/skills`
5. `.agents/skills` in the current directory and each parent up to the git root

`.agents/skills` is the vendor-neutral folder other tools install into (for example `npx skills add`), so skills you
installed for other agents show up in makora too.

## When two skills share a name

The first one found wins, and the others are hidden, with one exception:

- **Bundled skills win** over your copies. A pstack skill you installed in `~/.agents/skills` for another harness is
  hidden by makora's adapted copy, so the model never reads text written for a different tool.
- **`no-mistakes` is the exception: your copy wins.** `no-mistakes init` writes a skill that matches your installed
  binary; the bundled copy is pinned to whatever release the last sync picked.
- **Hidden skills are reported.** The splash shows a warning line, for example `makora's teach hides
  ~/.agents/skills/teach`, or `makora's skills hide 3 of yours: how, teach, …` when several are hidden.

To use your own skill whose name collides with a bundled one, rename its folder and its `name`.

## Keeping bundled skills current

A daily CI job repins both upstreams, regenerates the tree, checks it, and opens or updates a PR from branch
`bot/sync-skills`. If upstream starts using a Cursor term the adapter has no row for, the job fails instead of shipping
unadapted text, and a human adds the row. Never edit `apps/makora/skills` by hand; see
[development.md](../development.md).
