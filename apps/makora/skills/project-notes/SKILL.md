---
name: project-notes
description: "Write up a piece of work twice: strict technical docs in the project's docs/ folder, and a simpler note with a Pele-rendered diagram in the user's Obsidian vault. Use for /project-notes, \"write this up\", \"document this\", \"save it to my notes\" or \"add it to Obsidian\", and on your own at the end of a piece of work that changed behaviour, fixed a bug or measured something."
---

# Project notes

One piece of work gets two write-ups for two readers. The project's `docs/` is for whoever maintains the code: exact,
complete, and checkable. The Obsidian note is for the user reading later: the same facts, fewer of them, in plain
words, with one diagram. Neither replaces the other, and the note links to the doc.

## When to run

- The user asks: "write this up", "document this", "save it to my notes".
- On your own, at the end of a piece of work that changed what the project does, fixed a bug, or produced a
  measurement, when the system prompt's `notes` section is present. Say in one line that you are writing the notes.
- Not for a question you only answered, a change that touched no behaviour (formatting, a rename), or work the user
  told you to leave undocumented.

Write the notes after the work is verified, never before: a note records what was checked, with the output.

## Where things go

| What | Where | Style |
| --- | --- | --- |
| How a feature behaves, its settings and limits | `docs/` in the project, in the file that already covers the area | [references/docs-style.md](references/docs-style.md), reference doc |
| A measurement, an audit, a plan for what to build next | `docs/research/<topic>-<YYYY-MM>.md` | [references/docs-style.md](references/docs-style.md), research note |
| A run whose result must not be used | `INVALIDATED.md` beside the run's files | [references/docs-style.md](references/docs-style.md), invalidated runs |
| What changed today and why, a decision, a bug story | `<vault>/<folder>/<Project>/` | [references/obsidian-style.md](references/obsidian-style.md) |

Read the reference file for the kind of document you are about to write, before you write it.

The vault and folder are in the system prompt's `notes` section. Without that section, ask the user where their vault
is once, and tell them `notes.vault` in `~/.makora/settings.json` saves the answer. `<Project>` is the repository's
name as the vault already spells it: list the folder first and reuse an existing project folder before making one.

## Steps

1. **Collect the facts.** From the session: what was asked, what changed (files and commits), what was run to check
   it and what it printed, what was measured and under which conditions, what was tried and dropped, what is still
   open. Keep commands and their output verbatim. A fact you cannot point at (a file and line, a commit, a command's
   output) stays out of both write-ups.
2. **Write `docs/` first.** Update the existing file for the area; add a file only for a new area or a research
   note. Follow the project's own doc layout and its `AGENTS.md` where they say something.
3. **Write the Obsidian note from the doc.** Cut it down, do not rewrite the facts: the numbers, names and file
   paths are the same ones.
4. **Draw one diagram for the note** and render it with Pele (below).
5. **Link both ways.** The note's last line names the doc (`Technical version: docs/...` with the repository). Add
   the note to the project's index note (the `MOC` note) when the vault has one.
6. **Report** the paths of every file you wrote, in the reply.

Never write into a vault folder another tool owns. `memory.folder` (default `makora`) belongs to `/wiki`.

## Diagrams with Pele

Write the diagram as Mermaid in a `.mmd` file in the note's `assets/` folder, then render it:

```bash
node <this skill's folder>/scripts/render.mjs "<vault>/<folder>/<Project>/assets/<name>.mmd"
```

It writes `<name>.svg` beside the `.mmd` file and prints its path. Embed it in the note with `![[<name>.svg]]` and
keep the `.mmd` file, so the picture can be redrawn. The script renders flowcharts (`flowchart`), sequence diagrams
(`sequenceDiagram`) and state diagrams (`stateDiagram-v2`) with a Pele build that ships in this skill, so it needs no
install and no network. For text that is no such diagram it exits 1 and prints Pele's error: fix the Mermaid text and
run it again. Do not fall back to another renderer.

In `docs/`, a diagram stays a `mermaid` code block, which GitHub draws; no SVG is committed for it.

## What both write-ups keep

- Every number with its conditions: the model, version, sample size and command it came from.
- What was not checked, said in those words.
- A wrong earlier result is kept and marked, not deleted.
