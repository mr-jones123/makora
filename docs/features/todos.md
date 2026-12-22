# Todo list

Each conversation keeps a todo list the model works against. Every item says what to do and what shows it is done
(`done_when`), and an item is done only with evidence: a test name, a command and its result. "Done" is then something
you can check, not whatever the model says.

## What it does

- A cell calls the `todos` helper; each call is one commit of the conversation's `makora.todos` document:

  | Call | Effect |
  |---|---|
  | `await todos.intent(text)` | Set what the work is for; the title shown above the list |
  | `await todos.set([{"text": ..., "done_when": ...}, ...])` | Replace the list; ids `t1`, `t2`, ... in order |
  | `await todos.add(text, done_when)` | Add one item with the next free id |
  | `await todos.start(id, by=None)` | Work on `id`; the item worked on before goes back to open. `by` names who does it: `session` (the default) or a subagent's name |
  | `await todos.done(id, evidence)` | Close `id` with what shows its `done_when` holds |
  | `await todos.block(id, reason)` | Mark `id` blocked, with why |
  | `todos.list()` | The items: `id`, `text`, `doneWhen`, `status` (sync; `await todos.list()` is accepted too) |

- Refused with `HostError`, the list unchanged: an item without `done_when` or text, `done` without evidence, `block`
  without a reason, an id the list does not have.
- At most one item is `doing` at a time.
- `add` takes the number after the highest id, so an id names one item until the next `set`.
- A fork starts with the list as it stands. A detached cell cannot call `todos`, as with `memory`.
- The system prompt names the helpers. pstack skills reach them through `makora-adapter`: "Open a todolist" and "Copy
  its steps into the todolist tool" map to `todos.set`, also in the copy embedded in `poteto-mode`.

## Subagents

`spawn(..., todos=[...])` seeds a child's list; its record and result say how many items are done and which are not
([subagents.md](subagents.md#a-todo-list-for-the-child)).

## In the TUI

- The dock shows `todos 2/5 · t3 <text>` (items done of all, then the item being worked on) before the kernel label
  and the compaction state, so a narrow row cuts those two first. It is left out while the list is empty.
- The panel opens by itself when the shown conversation gets a list (plan approval seeds it, or `todos.set` fills
  it); from then on `ctrl+t` (`app.todos`, listed in `/keybindings`) opens and closes it above the dock: the intent title (when
  set) heads it, then one row per item, `○`
  open, `◐` doing, `●` done, `⊘` blocked, with its "done when" (or why it is blocked) dimmed below; a
  started item ends with who is doing it, `· session` or `· <agent name>`. A list longer than
  the panel's 12 rows shows the items around the one being worked on, with `↑ N more` and `↓ N more`. In the aside
  pane, `ctrl+t` still sends the aside's answer to main.
- The panel follows the list within a second of a change, also while a cell is still running.
- `apps/makora/scripts/tmux-todos.sh` drives it in tmux with the fake model.

## What it does not do

- No list shared across conversations or sessions.
- No intent across conversations: each conversation's own document holds its intent, like its items.
- No automatic `done` when checks pass: the model says done and gives the evidence.
