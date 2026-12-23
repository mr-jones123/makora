# Plan mode

`/plan` puts the session in plan mode: the tree cannot move while you and the model argue about the plan, and the
plan is a file you can read, edit and later hand to a pull request.

## What it does

- `/plan` toggles it, `/plan on` and `/plan off` set it. The mode belongs to the session, not the home: a second
  session, or a fork, has its own.
- While it is on, the model's prompt gains one section: plan mode is on, the only file it may write is a plan under
  the session's folder, and when the plan is ready it calls `plan_ready(path)` and ends its turn (see [Review](#review)).
- `write()` and `edit()` to anything outside that folder are refused, and the cell raises `HostError` with the reason
  (`plan mode: write the plan under <dir>, not the code`). The file is untouched, so a stray edit is a refusal the
  model reads, not a diff you find later. The guard does not see a `bash` command that writes; that is the known hole.
- The TUI shows it: a `plan mode` tag in the top bar after the version, and the editor's box in the warning color.
- While it is on, every message you send opens its run with the bundled [plan](../features/skills.md) skill, once per
  context, instead of the playbook its words would route to: a Feature or Bug fix playbook asks for edits plan mode
  refuses, and the plan skill already covers reading the code.
- With plan mode off, the plan skill opens for a request that asks to plan, design or think through a change, so the
  model writes the plan before the first edit even when you forget `/plan`.
- Review subagents and bash jobs are allowed in plan mode: the plan skill says to fan research out with
  `spawn(name, brief, mode="review")` and `collect`/`wait_agents`, settle contested shapes with `architect` or `arena`,
  and start long commands as jobs (`bash(..., yield_after=...)`), as the playbooks ask outside plan mode.

## Review

When the plan is ready, the model calls `await plan_ready(path)` and ends its turn. The call checks that `path` is a
file under the session's plans folder (a `HostError` otherwise), records the conversation's `makora.plan-review`
document as pending and returns at once: the model does not wait on you, so no cell is parked and a restart loses
nothing.

The TUI then opens the review screen: the whole plan, drawn with the transcript's markdown renderer (headings, bold,
lists, code blocks, tables, and mermaid as box art; a diagram wider than the screen is clipped with a note naming its
columns), titled `Plan ready: <file>`, scrolled with
the select keys. Its hint row has the three answers:

| Key | Answer | Effect |
|---|---|---|
| `enter` | Approve and implement | Plan mode off, the review `approved`, the todo list set from the plan's "Slices" section, and `Plan approved: implement <path>.` sent to the model |
| `r` | Keep planning | A field for what should change; the review `revise`, and `Keep planning <path>: <feedback>` sent; plan mode stays on |
| `esc` | Close | Back to the main screen; the review stays pending, the top bar shows `plan ready /plan review`, and `/plan review` opens it again |

An answer's document changes go into the commit that admits its message, so after a crash or restart either both are
there or neither is: plan mode is never off without the "implement" message, or the reverse. The message is queued
after a turn still running.

Approving seeds one todo item per numbered item of the plan's `## Slices` section; the item's `Done when:` text (on its
line or a line indented under it) becomes the item's `done_when`, and a slice without one gets "the plan's Checks for
this slice pass". The list's intent title (the todo panel's heading) becomes the plan's first `# ` heading when it has
one. A plan without a Slices section leaves the todo list as it is.

Where nobody can review (print mode, a subagent), `plan_ready` records nothing and answers "no reviewer here; plan mode
stays on". A detached cell cannot call it. Each `plan_ready` opens the screen once; calling it again after changing the
plan opens it again.

## Where the plans are

`<home>/plans/<session-id>/<date>-<slug>.md`, one folder per session, removed with the session. `--continue` and a
restart keep the folder; a fork starts its own.

Nothing in the repo changes, so nothing needs cleaning up afterwards. When you agree with the plan, copy what belongs
in the history into `docs/` or a pull request body, or leave it in the session folder as the record of the decision.

## Keys and commands

| Input | Effect |
|---|---|
| `/plan` | Toggle plan mode; the notice names the folder |
| `/plan on`, `/plan off` | Set it; `/plan off` stays the manual way out without a review |
| `/plan review` | Open the review screen on the plan waiting for your answer |
| `enter`, `r`, `esc` in the review screen | Approve, keep planning, close (`app.planReview.*` in `/keybindings`) |

## What it does not do

The plan is not rendered in a pane yet: read the file with the normal file tools, or open it in your editor. A pane
with mermaid diagrams and a side thread for questions is the next slice, and it reads the same folder.
