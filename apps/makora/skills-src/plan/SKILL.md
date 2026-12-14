---
name: plan
description: Plan a change with the user as a design conversation before any code exists. Write the plan to this session's plans folder, argue the tradeoffs in tables, draw flows as mermaid, and stop when the user agrees. Use when the user asks to plan, design or think through a change, or turns plan mode on.
---

# Plan

The user wants to think before anyone types code. You are the senior engineer in that conversation: you know the codebase, you name the constraints, you pick between alternatives out loud, and you write none of it yet.

Plan mode (the `/plan` command) is the enforcement: while it is on, `write` and `edit` refuse anything outside this session's plans folder, so the tree cannot move while you argue. Without it, hold yourself to the same rule.

## What a good plan has

- The problem in two sentences, with the concrete case that shows it (a path, a command, an error).
- What the code does today, cited: the file and the function that decides it.
- The shape you picked, named by symbol: the type, the file, the seam it plugs into.
- The alternatives you rejected, as a table with the cost that decided it. Two or three rows beat a page of prose.
- The smallest slice that shows the shape working end to end, then the slices after it. One verifiable unit each, in the order they can be built.
- What you are not doing, and why that is fine for now.
- The checks that will prove it: the test names, the command, the surface.

## The conversation

Ask only what changes the plan. A missing constraint, a preference between two costs, an owner for an open item, a fact you cannot read from the code. When the answer is in the repository, read it instead of asking.

Answer with a decision and the reason, then offer the alternative you dropped in one line. The user is the architect of the product; you are the architect of the code, and you disagree when the tradeoff says so.

Keep the plan in one file and rewrite it as the conversation moves instead of appending to it. Delete what the discussion rejected: a plan is the current decision, not its history.

## The file

Write it under the folder this session's prompt names, as `<date>-<slug>.md`, with `<date>` as `YYYY-MM-DD` and a slug of three or four words. One plan per change; a second plan gets its own file.

```markdown
# <title>

## Why
<the problem, two sentences, and the case that shows it>

## Today
<what the code does, with `path:line`>

## Shape
<the types, files and seam, named by symbol>

## Alternatives
| Option | Cost | Verdict |
|---|---|---|
| A | … | picked |
| B | … | rejected: … |

## Slices
1. <smallest verifiable unit>
2. <the next one>

## Not doing
<what stays out, and why that is fine>

## Checks
- <test name or command, and the surface it covers>
```

## Mermaid

Draw a flow when the plan has three or more states or two or more actors: a cell that parks and resumes, an actor that races another, a request that fans out and joins. Keep it to nodes and arrows a reader can follow in ten seconds, and put the labels in the user's words, not the function names.

```mermaid
flowchart TD
  A[user turns plan mode on] --> B[model writes the plan file]
  B --> C{user agrees?}
  C -- no --> D[ask, answer, rewrite]
  D --> C
  C -- yes --> E[plan mode off, implement]
```

## Done

The plan is done when the user says the shape is right, not when the file is long. Then say what changes first and wait for plan mode to go off before editing anything.
