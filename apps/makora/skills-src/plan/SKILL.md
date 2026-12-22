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
- The smallest slice that shows the shape working end to end, then the slices after it. One verifiable unit each, in the order they can be built, each with a `Done when:` line saying what shows it is done (a test name, a command and its result). Approving the plan turns each slice into a todo item with that line as its `done_when`.
- What you are not doing, and why that is fine for now.
- The checks that will prove it: the test names, the command, the surface.

## The conversation

Ask only what changes the plan. A missing constraint, a preference between two costs, an owner for an open item, a fact you cannot read from the code. When the answer is in the repository, read it instead of asking.

Answer with a decision and the reason, then offer the alternative you dropped in one line. The user is the architect of the product; you are the architect of the code, and you disagree when the tradeoff says so.

Keep the plan in one file and rewrite it as the conversation moves instead of appending to it. Delete what the discussion rejected: a plan is the current decision, not its history.

## Fan out the research

A plan over more than one file is research, not memory. In plan mode nothing may be written, so every seat is a
review child: `await spawn(name, brief, mode="review")` runs in its own checkout at HEAD and throws its changes
away. Fan them out in one cell, one self-contained question each (how a subsystem works, where a constraint
lives, what a change touches), and read them with `await collect(names)` or the `wait_agents` tool; cite their
findings as `path:line`.

Long commands go out as jobs: `r = await bash("...", yield_after=10)` returns at once and `await r.job.result()`
waits; a `<job_result>` arrives when you end your turn. When two shapes could work, settle the shape with the
`architect` skill, or an `arena` of review children.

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
   Done when: <the test or command that shows it works>
2. <the next one>
   Done when: <…>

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
  C -- yes --> E[plan_ready: user approves in the review screen]
  E --> F[plan mode off, implement]
```

## Done

The plan is done when the shape is right, not when the file is long. Then call `await plan_ready(path)` with the plan's path, say in one line what changes first, and end your turn. The user approves it or asks for changes in a review screen; the answer arrives as your next message. Approval turns plan mode off and sets the todo list from the slices: implement then, not before. Feedback means rewrite the plan and call `plan_ready` again. Where `plan_ready` answers that there is no reviewer, ask the user in your answer instead and wait for plan mode to go off before editing anything.
