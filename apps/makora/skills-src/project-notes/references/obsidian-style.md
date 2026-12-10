# Style for the Obsidian note: the same facts, easier to read

The vault is the user's own reading copy. Keep the facts of the `docs/` version and drop the detail a reader does not
need to follow the story. Simplify the wording, never the truth: a number, a name or a file path in the note is the
same one as in the doc.

## What "simplified" means here

- **Short sentences, plain words.** Aim for under 20 words a sentence. Define a term the first time, in half a line,
  or put it in the project's glossary table.
- **One idea per section, at most five bullets per list.** If a list needs more, it is two lists.
- **One diagram per note**, rendered with Pele, placed right after the opening section. Six to ten boxes: what the
  reader must picture, not every component. Label the arrows with what moves along them.
- **A small example in place of a general rule** where one exists: the input, what happened, what happens now.
- **Keep**: what changed, why, the one or two numbers that matter (with their conditions in a few words), what to
  remember, what is still open.
- **Leave out**: exhaustive option tables, every edge case, internal function names that the story does not need.
  The doc has them, and the note links to it.
- **File paths stay**, in backticks, for the two or three files a reader would open first.

## Every note

```markdown
---
tags: [<project>, <kind>]
date: <YYYY-MM-DD>
---
# <Title that says the point>

Back: [[<Project> MOC]]

<Two or three sentences: what this is about and how it turned out.>

![[<name>.svg]]

## <sections for the kind of note, below>

Technical version: `docs/<file>.md` in `<repository>`.
```

Use the vault's existing tags, link style (`[[wikilinks]]`) and index note. Look at two existing notes in the
project's folder before writing, and match them.

## Kinds of note

**Work log** (`<YYYY-MM-DD> <what changed>.md`): the default for a finished piece of work.
- `## What changed`: three to five bullets, each one behaviour the user would notice.
- `## Why`: the problem, with the concrete case that showed it.
- `## How it works now`: the diagram's story in words, five steps at most.
- `## Checked`: what was run and the result, one line each.
- `## Still open`: what was not done or not checked.

**Debugging story** (`Debugging stories/<YYYY-MM-DD> <symptom>.md`): for a bug.
- `## Symptom`, `## What I checked`, `## Cause`, `## Fix`, `## Remember`.
- The diagram shows the path that went wrong, with the failing step marked in its label.
- Add the note at the top of `Debugging stories MOC.md`.

**Decision** (`Decisions/<YYYY-MM-DD> <what was decided>.md`): for a choice between options.
- `## Decision` in one sentence, `## Options` as a table (Option, Good, Bad), `## Why this one`,
  `## What would change it`.

**Concept note** (`<Concept>.md`, no date): for how a part of the project works. Update the existing note when
there is one; do not write a second note for the same concept.
- `## The simple idea`, the diagram, `## Building blocks` as a table (Block, What it does, Code), `## Remember`.

## The diagram

- Pick the type by what the note explains: a `flowchart` for how pieces connect or what happens in order, a
  `sequenceDiagram` for who tells whom, a `stateDiagram-v2` for something that moves between states.
- Node text is what a person would call the thing ("Your message", "Router"), not an identifier.
- Left to right (`flowchart LR`) for a flow of up to six steps, top to bottom (`flowchart TB`) beyond that.
- No colors in the Mermaid text: the renderer sets light and dark colors.
- Save the `.mmd` file and the `.svg` in the project folder's `assets/`, named after the note.
