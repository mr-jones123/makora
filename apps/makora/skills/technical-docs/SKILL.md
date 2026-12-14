---
name: technical-docs
description: Write a project's technical documentation the way a stranger reads it and an agent acts on it: a thesis line, measured numbers with the protocol that produced them, every claim tied to the file that implements it, limits named where a reader would trip, and comparisons as tables. Use when the user asks to write, rewrite or review a README, docs/, a design note or a feature description.
---

# Technical docs

The reader is a stranger with a deadline and, increasingly, an agent that will act on what it reads. Both need the same thing: every sentence either says what the code does, how much, under what conditions, or what it cannot do. Anything else is noise they have to filter.

## The shape

Two documents, and the README says which is which:

- **README**: a five-minute briefing that ends in a decision. What it is, the one-sentence thesis, what makes it different, how to run it, what it costs.
- **`docs/reference.md`**: the exhaustive appendix. Every option, threshold, constant, rule and limitation, one entry each, with the value and the file.

The README links to the reference for anything a reader would need to look up; the reference never repeats the pitch.

## The thesis line

One bold sentence under the title that says what the thing is and how it is different, with the contrast made explicit:

> **A terminal coding agent that programs its way through your work instead of picking tools from a menu.**

Not "a powerful agent for your terminal". The second one could be any product; the first one stops a reader who wants the thing you built.

## Claims carry three things

A claim earns its place when it names **the mechanism**, **the number with its unit and where it comes from**, and **the file that implements it**. In that order.

| Weak | What ships |
|---|---|
| "Fast startup" | "Starts in 40 ms: `time makora --version`, 12 runs on an M2 Air, p50" |
| "Bounded context" | "A 10 MB log never enters the context: `rlm.load` keeps a handle with its size and digest, and `search` returns offsets, not text (`packages/…/handle.ts`)" |
| "Configurable limits" | "`MAX_DEFER_EDITS = 3`: after three writes to the same file an open obligation ages back into a refusal (`src/hygiene.rs`)" |
| "Handles large repos" | "Indexes 120k files in 9 s (cold cache, 4 cores), using 380 MB of disk in `.git/index`" |

An unexplained adjective ("robust", "blazing", "seamless", "production-ready") is a placeholder for a number you did not measure. Delete it or measure it.

## Numbers need their protocol

A number without its conditions is a guess wearing a suit. Give the reader what they need to judge it and to reproduce it:

- **What was measured**: tasks, files, tokens, milliseconds, dollars. Unit always present.
- **On what**: model, version, hardware, dataset size, cold or warm cache.
- **How many trials**, and whether that is enough. If the sample is thin, say so in the same breath: "one or two trials per task, so read these as indicative". That sentence buys more trust than any marketing number.
- **Where it lives**: a link to the benchmark protocol and to the raw results, not a screenshot.

Never compare against a rival without naming the rival's version, the model and the settings both ran with.

## Features are a mechanism, then a limit

Each feature gets the same four beats, in this order:

1. **What it does**, one line, in the user's words.
2. **How it works**, as numbered steps or a short runnable example. Real calls, real paths, runnable as written.
3. **What it costs**: a number, a bound, or the thing the user gives up.
4. **Where it stops**: the case it does not handle, and what to do instead.

A feature without beat 4 is a bug report waiting to happen, because the reader will assume the limit does not exist.

## Limitations get their own section

A `## Limitations` or `## What it does not do` section, and inline limits where a reader would otherwise trip. Say what breaks, what is untested, what is slow, what needs a dependency, what a version does not have yet. If a claim only holds under a condition, the condition goes in the same sentence as the claim.

Name the workaround when one exists: "without the sandbox, run it in a container; a plain temp dir is not a boundary".

## Comparisons are tables

| Option | What it gets you | What it costs |
|---|---|---|
| Default | … | … |
| Alternative | … | … |

State the cost that decided it. A comparison without a cost column reads like advertising; a reader who sees the tradeoff trusts the recommendation.

## Explain the domain, not the diff

Describe the system as it now is. A reader does not care which release added a field; they care what the field means, its type, its bounds, and what happens when it is wrong. Changelogs hold history, docs hold the present.

## Writing for Obsidian

When the destination is an Obsidian vault rather than `docs/`, the content gets simpler and the diagrams do not: a
note is read in a pane on a phone as often as on a desktop.

- **Mermaid, always, for a flow.** Three or more states, or two or more actors, and the note carries a mermaid diagram
  instead of a paragraph describing one. Write the source in a fenced block; never paste a screenshot. The source stays
  editable and renders to the reader's theme.
- **Pele renders it.** [Pele](https://pele.run/) is the Mermaid-to-SVG renderer Obsidian uses: zero dependencies,
  0.05 to 0.3 ms per diagram, and every diagram type built into Mermaid 12.1.0 plus its own. Check the shape you need on
  [pele.run/examples](https://pele.run/examples) before writing it: `flowchart`, `sequenceDiagram`, `stateDiagram-v2`,
  `classDiagram`, `erDiagram`, `C4Context`, `gantt`, `timeline`, `mindmap`, `architecture`, `swimlane`, `wardley`.
- **Theme with CSS variables, not colors.** Pele exposes `--pele-bg`, `--pele-fg`, `--pele-muted`, `--pele-line`,
  `--pele-surface`, `--pele-surface-alt` and `--pele-border`, so one diagram reads on a light and a dark theme. A
  diagram that only works on one background is a bug, and the fix belongs in the diagram, not in the note.
- **Pele's output is static SVG.** Mermaid.js interactions such as `click` handlers and callbacks do nothing; do not
  rely on them.
- **One diagram per note**, placed where the reader meets the decision it explains, with labels in the reader's words.
  A diagram is a claim like any other: it has to match the code.
- In makora, the `project-notes` skill writes the note and renders the diagram with its vendored Pele script; this
  skill decides what the diagram must say.

## Anti-patterns

- The adjective with no number: "fast", "lightweight", "scalable".
- The claim with no file: "handles any format".
- The comparison with no version.
- The number with no unit or no protocol.
- The feature list with no limits.
- "Simply", "just", "easily": each one hides a step the reader will hit.
- A screenshot where a command would do.
- A doc that describes the code you meant to write.

## Before you publish

- Does the first screen say what this is and why it is different?
- Is every number paired with its unit and how it was measured?
- Does every architectural claim name a file?
- Is there a limitations section, and does it admit something real?
- Can a reader run the examples as written?
- Would an agent reading only this file do the right thing without asking a question?
