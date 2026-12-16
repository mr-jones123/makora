# Todo list

Each conversation keeps a todo list the model works against. Every item says what to do and what shows it is done
(`done_when`), and an item is done only with evidence: a test name, a command and its result. "Done" is then something
you can check, not whatever the model says.

## What it does

- A cell calls the `todos` helper; each call is one commit of the conversation's `makora.todos` document:

  | Call | Effect |
  |---|---|
  | `await todos.set([{"text": ..., "done_when": ...}, ...])` | Replace the list; ids `t1`, `t2`, ... in order |
  | `await todos.add(text, done_when)` | Add one item with the next free id |
  | `await todos.start(id)` | Work on `id`; the item worked on before goes back to open |
  | `await todos.done(id, evidence)` | Close `id` with what shows its `done_when` holds |
  | `await todos.block(id, reason)` | Mark `id` blocked, with why |
  | `todos.list()` | The items: `id`, `text`, `doneWhen`, `status` |

- Refused with `HostError`, the list unchanged: an item without `done_when` or text, `done` without evidence, `block`
  without a reason, an id the list does not have.
- At most one item is `doing` at a time.
- `add` takes the number after the highest id, so an id names one item until the next `set`.
- A fork starts with the list as it stands. A detached cell cannot call `todos`, as with `memory`.

## What it does not do

- No list shared across conversations or sessions.
- No automatic `done` when checks pass: the model says done and gives the evidence.
