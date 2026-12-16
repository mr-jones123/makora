# Plan mode

`/plan` puts the session in plan mode: the tree cannot move while you and the model argue about the plan, and the
plan is a file you can read, edit and later hand to a pull request.

## What it does

- `/plan` toggles it, `/plan on` and `/plan off` set it. The mode belongs to the session, not the home: a second
  session, or a fork, has its own.
- While it is on, the model's prompt gains one section: plan mode is on, the only file it may write is a plan under
  the session's folder, and it implements only after you turn the mode off.
- `write()` and `edit()` to anything outside that folder are refused, and the cell raises `HostError` with the reason
  (`plan mode: write the plan under <dir>, not the code`). The file is untouched, so a stray edit is a refusal the
  model reads, not a diff you find later. The guard does not see a `bash` command that writes; that is the known hole.
- The TUI shows it: a `plan mode` tag in the top bar after the version, and the editor's box in the warning color.
- While it is on, every message you send opens its run with the bundled [plan](../features/skills.md) skill, once per
  context, instead of the playbook its words would route to: a Feature or Bug fix playbook asks for edits plan mode
  refuses, and the plan skill already covers reading the code.
- With plan mode off, the plan skill opens for a request that asks to plan, design or think through a change, so the
  model writes the plan before the first edit even when you forget `/plan`.

## Where the plans are

`<home>/plans/<session-id>/<date>-<slug>.md`, one folder per session, removed with the session. `--continue` and a
restart keep the folder; a fork starts its own.

Nothing in the repo changes, so nothing needs cleaning up afterwards. When you agree with the plan, copy what belongs
in the history into `docs/` or a pull request body, or leave it in the session folder as the record of the decision.

## Keys and commands

| Input | Effect |
|---|---|
| `/plan` | Toggle plan mode; the notice names the folder |
| `/plan on`, `/plan off` | Set it |

## What it does not do

The plan is not rendered in a pane yet: read the file with the normal file tools, or open it in your editor. A pane
with mermaid diagrams and a side thread for questions is the next slice, and it reads the same folder.
