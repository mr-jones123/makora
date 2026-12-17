# The Python REPL

The model works through `python`: a persistent Python REPL that runs in the conversation's directory. Variables,
functions and imports stay between cells, so the model can load a large file once, keep it in a variable, and print
only what it needs. File and shell work happens from Python, through helpers that makora records like any other tool
call. Internals: [architecture/repl.md](../architecture/repl.md).

## Requirements

The first cell builds makora's Python environment at `~/.makora/python/venv` (under `MAKORA_HOME` when set): a Python
3.12 environment made with [uv](https://docs.astral.sh/uv/), with dill installed. Without uv, makora falls back to
`python3 -m venv` and pip, which needs Python 3.11 or newer. Both paths download dill once, so the first cell needs
network access. When neither works, the cell fails and says to install uv.

## Helpers in every cell

Every cell starts with these names defined. The async ones need `await`; top-level `await` works in a cell.

| Helper | Does |
| --- | --- |
| `await read(path, offset=None, limit=None)` | Without `offset` and `limit`, returns the whole file. A line over 51,200 bytes raises `HostError`. With them, returns one page: `offset` is the first line (1-based), `limit` the number of lines, cut at Durable's `read` limits |
| `await write(path, content)` | Writes the file |
| `await edit(path, [{"oldText": ..., "newText": ...}])` | Replaces each `oldText` with its `newText` |
| `await edit(path, old, new)` | The same for one replacement |
| `await bash(command, timeout=None, yield_after=30)` | Runs a shell command; `timeout` in seconds stops it. Returns a `BashResult` with `.output`, `.exit_code`, `.truncated` and `.full_output_path`; `print()` shows the output, and `[exit code N]` when it is not 0. A command still running after `yield_after` seconds (`None`: no limit) runs on as the result's `.job`: see [Background jobs](#background-jobs) |
| `await jobs.list()` | This conversation's background jobs: id, command, status, and `exitCode` once done |
| `await llm(prompt, schema=None, model=None, timeout=300)` | One model call without tools, with the conversation's model unless `model` (`"provider/modelId"`) says otherwise. Returns the text. With `schema` (a JSON Schema, or a pydantic model class), returns the parsed JSON value after checking it against the schema |
| `show(image)` | Shows the model an image with the cell's result: a path, bytes, the value `await read("x.png")` returns, or a PIL image. See [Showing the model an image](#showing-the-model-an-image) |
| `ctx.input()` | The latest user message's text (an attached image as its token, `[image #1]`) |
| `await ctx.transcript(limit=20)` | The newest `limit` transcript messages, oldest first, as dicts with `id`, `kind`, `role` and `text`. Tool results add `toolName` and `isError`, and assistant messages add `toolCalls` |
| `await spawn(...)`, `collect`, `send`, `merge`, `stop`, `remove`, `agents.list()`, `agents.get(name)`, `agents.recent(name)` | Subagents: see [subagents.md](subagents.md#start-one-from-a-cell) |
| `await memory.search(query, limit=8, episodes=False)`, `await memory.get(id)` | What earlier sessions of this project concluded: claims with their evidence. See [memory.md](memory.md) |
| `await todos.set(items)`, `todos.add`, `todos.start`, `todos.done`, `todos.block`, `todos.list()` | The conversation's todo list: each item has a `done_when`, and closes only with evidence. See [todos.md](todos.md) |
| `await plan_ready(path)` | Plan mode: hand the finished plan at `path` (under the session's plans folder) to the user for review, then end the turn. See [plan.md](plan.md#review) |
| `await quiz.publish(bank)` | The `session-quiz` skill's hand-off: checks the question bank, saves the quiz page and opens it; returns `{path, range, commits, opened}`. See [quiz.md](quiz.md) |

A failed call raises `HostError`. A `bash` command that exits with a non-zero code does not raise: check
`.exit_code`.

```python
src = await read("src/session.ts")
calls = [line for line in src.splitlines() if "await " in line]
print(len(calls), "awaits")
result = await bash("npm test -- --test-name-pattern session")
print(result.exit_code, result.output[-2000:])
```

What the model sees of a cell is its printed output (the last 16,000 characters) and the `repr` of the cell's final
expression, shown as `Out: ...`. A cell stops after 600 s unless the model passes another `timeout`. Esc interrupts
the running cell. `sys.exit()` ends the cell, not the REPL.

## Showing the model an image

`show(image)` attaches an image to the cell's result, so the model sees it on its next turn:

```python
show("screenshot.png")                    # a path
show(png_bytes)                           # bytes
show(await read("diagram.png"))           # what read() returns for an image
from PIL import Image; show(Image.open("photo.jpg").rotate(90))   # a PIL image, when Pillow is installed
```

`show` is synchronous and returns `None`. Each call writes one line to the cell's output, which the model and the
transcript both see:

| Line | Means |
| --- | --- |
| `image · png · 800×600` | Attached as it is |
| `image · jpeg · 2000×1500 (resized from 4000×3000)` | Scaled down and re-encoded to fit the model's limits (2000×2000 pixels and 4.5 MB, unless the model declares others) |
| `image not shown: a cell shows at most 4 images` | The fifth and later images of a cell |
| `image not shown: faux-2 cannot see images` | The conversation's model takes no images |
| `image not shown: it is not a PNG, JPEG, GIF, WebP or BMP image` | The bytes are not an image makora can read |

Anything else raises: `TypeError` for an argument of another type, `ValueError` for more than 50 MB. The images are
saved with the cell's result like any tool result, so they survive a crash and a resume. `ctx.transcript()` gives
messages' text only, never the images' bytes. Pasting images into a message is in [tui.md](tui.md#images).

## Background jobs

![Two background jobs, each in its own color in the jobs panel, then their finished rows](../demos/jobs.gif)

A command that outlives its `yield_after` seconds (30 by default) keeps running outside the cell, after the cell ends,
and the cell gets a `BashResult` whose `.job` is that command:

```python
r = await bash("npm test")      # ended within 30 s: r.output, r.exit_code as always
print(r)                        # still running: the output so far, then a note naming the job
r.output_so_far                 # what it printed in its first 30 s
r.output                        # still running: raises JobRunning, which says how to wait for it
result = await r.job.result()   # the BashResult a blocking call would give
r.running                       # asked now
await r.job.cancel()            # stops the command and every process it started
await jobs.list()               # this conversation's background jobs
```

A running result's `.output` and `.exit_code` raise rather than return partial values, so code that reads them, such
as `if r.exit_code != 0:`, stops with a message instead of acting on a command that has not ended:

```text
JobRunning: bash is still running as job-3f2a91c0 after 30 s: `await <result>.job.result()` waits for it and gives
its full BashResult; with no cell waiting, its result arrives as a <job_result> message when it ends
```

The command is not run again: it keeps running, and its result reaches the conversation either way.
`await r.job.result(wait=10)` raises `TimeoutError` when the job is still running after 10 seconds. A job that timed
out, was cancelled or was lost raises `HostError` from `result()`, as a blocking `bash()` raises for a timeout.

When a job ends and no cell is awaiting it, the conversation gets a message:

```text
<job_result id="job-3f2a91c0" status="done" exit="0">
$ npm test
...its last 20 lines...
</job_result>
```

It starts a run when the conversation is idle, and waits for the current run otherwise; a subagent's job wakes it as a
message from its parent would. The transcript shows it as `job job-3f2a91c0 · done`. A job a crashed or killed makora
left running is reported with `status="lost"` when the session opens again: its command ended with that process.
Closing a session stops its running jobs, and stopping or removing a subagent stops its jobs without telling it,
so their results do not wake it again; a finished subagent's jobs run on and wake it when they end.

While jobs run, a panel above the dock lists them, each in its own color, with its elapsed time, its command and its
last output line; the dock counts them. A finished job's row keeps that color, and a result still waiting for the next
turn shows as its row marked `(queued)`.

### A message ends a wait

![A cell waiting on a 40-second job; a message from the user ends the wait at once and the job runs on](../demos/steer.gif)

A message you send while a cell waits on a job (`await r.job.result()`, a `bash()` inside its `yield_after`) or on
subagents (`collect()`, `wait_agents`) ends the wait within a moment: the cell raises `MessageWaiting`, the job or the
children run on, and the model reads your message. Enter sends a message into the running turn this way; Alt+Enter
queues it until the turn ends.

## Detached cells

![A cell detaches after 3 s; the next cell runs in a side kernel while it trains](../demos/detach.gif)

A cell still running after 10 seconds (`detachAfterSeconds` in `settings.json`, or `detach_after` on the call)
detaches: the `python` call returns with the output so far, the cell runs on, and its end arrives as a
`<cell_done id="cell-N">` message with its output. The jobs panel lists it while it runs. A detached cell keeps its
`read`, `write`, `edit`, `bash()` and `llm()`; `spawn`, `send`, `collect`, `memory`, `todos`, `plan_ready`, `quiz` and `show` say to run them
in a new cell.

While a cell is detached, the next cells run in a side kernel, restored from the variables before the detached cell.
When the detached cell ends, the side kernel's changes merge back: a variable only the side changed is taken, and one
both changed keeps the detached cell's value, with the side's in `side_conflicts[name]`; the `<cell_done>` names
them. With snapshots off a second cell is refused until the first ends. A detached cell a crash cut off is reported
once as lost when the session reopens.

## Loki checks

In any git repository, when a `loki` binary is found (`LOKI_BIN`, else `loki` on `PATH`), makora runs
[Loki](https://github.com/alfredosdpiii/loki) on the model's writes, as Ultron does. A policy (`.loki/loki.json`) only
tunes the rules; without one Loki applies its built-in rules, and writes no files:

| When | Check | When Loki objects |
| --- | --- | --- |
| Before `write()` or `edit()` changes a file | `loki protect` on the file's new content | `HostError` with Loki's reason; the file is unchanged |
| Before `bash()` runs a command | `loki shell-writes`: does it write a source file by redirect, `tee`, `sed -i`, `cp` and the like | `HostError` "bash command was not run: ..."; use `write()`/`edit()` |
| After the cell | `loki hook` on files the cell changed by other means (a script, a build) | Loki's notes at the end of the cell's result |

A note that does not block (an advisory) is added to the cell's result. A check that takes too long lets the write
through with "Loki did not check this write". Without a `loki` binary, the first cell of the session says "Loki not
found; writes are not checked" once, with the install command, and writes go unchecked. Outside a git repository Loki
is never run. `"loki": { "enabled": false }` in `~/.makora/settings.json` turns it off everywhere, read at every cell;
to tune or quiet it in one repository, write a `.loki/loki.json` there. makora never creates or edits `.loki/`, and
in a repository without a policy Loki leaves no files (with a policy, Loki keeps its caches under `.loki/`).
Install Loki with `cargo install loki-guardrails`.

## Secret masking

Values that look like secrets (API keys, tokens, private keys, passwords in URLs) become `[REDACTED:<kind>]` in
everything a cell sends to the model and the transcript: its output, its last value and traceback, notices, the
argument previews of its helper calls, and `<job_result>` messages. Variables keep the real values, so a cell can still
use a key it read. The rules are Ultron's (`src/repl/secret-patterns.json`); masking is always on.

## Cells in the TUI

Each cell is one line in the transcript, numbered per conversation:

```text
✓ python · cell 3 · print(await bash("echo hello; sleep 2")) · 2.3s
```

The line shows the first non-empty line of the code. While the cell runs, the marker is a spinner and the time
counts up. `✗` marks a cell that ended with an error, an interrupt, or a dead kernel.

Ctrl+O expands every cell: the code under `│`, the last 20 lines of output under `┆`, and one `↳` line for each call
the cell made, each with its own marker and duration:

```text
✓ python · cell 3 · print(await bash("echo hello; sleep 2")) · 2.3s
  │ print(await bash("echo hello; sleep 2"))
  ┆ hello
  ↳ ✓ bash · echo hello; sleep 2 · 2.1s
```

A nested call shows its own spinner while it runs. Print mode (`makora -p`) prints one summary line per finished cell
to stderr.

The activity row shows the root conversation's kernel once a cell has started one:

| Label | Means |
| --- | --- |
| `py starting` | The kernel is starting (the first cell also builds the environment) |
| `py running 3 vars @ cell 7 45 MB` | Running; the last snapshot after cell 7 holds 3 variables; the kernel's peak memory is 45 MB |
| `py restored 3 vars @ cell 7 45 MB` | Started again with variables restored from cell 7; becomes `running` after the next cell |
| `py dead (exit 1)` | The kernel exited; shown as a warning. The next cell starts a new one |

With snapshots off, the label has no `@ cell N` and the variable count stays at 0.

## What survives a crash

After each cell, makora saves the variables that can be pickled and a git tree of the worktree, then commits the
cell's result. The next kernel restores the newest saved cell. This happens when the kernel dies (out of memory,
`os._exit`, a native crash, a cell that ignores interrupts) and after makora itself is killed and the session is
opened again with `makora --continue`.

The restoring cell's output starts with a notice, which the model reads:

```text
Kernel restarted. Variables restored to after cell 2: x.
Files changed since cell 2 (not restored): notes.md
Dropped: conn (unpicklable), big (over cap)
Failed: model (blob missing (pruned or never written))
```

- **Restored** names hold the values they had after that cell.
- **Files changed** lists files that differ from the worktree as it was after that cell. makora does not change
  files back.
- **Dropped** variables could not be saved: values that cannot be pickled, such as open connections and sockets, and
  values whose pickle exceeds 64 MiB.
- **Failed** variables were saved but would not load.
- Modules come back by replaying their `import` statements.

The cell that was running when the kernel died is lost and is not run again. Its result says
`kernel died (exit 1) during cell 3`. A cell that was running when makora was killed ends as interrupted. Processes the
cells started are killed with the kernel and are not restarted.

## Turning durability off

Snapshots are on by default. Two ways turn them off:

- `"snapshots": false` in `~/.makora/settings.json`. Sessions are still saved, but variables are not. The setting is
  read at every cell. After a kernel restart, the cell says `Kernel restarted empty: variables of earlier cells were
  lost (snapshots are off).` With snapshots on, but no earlier cell that saved any, it says `Kernel restarted empty:
  no earlier cell saved a snapshot, so their variables were lost.`
- `makora --ephemeral`. The whole session lives in memory: no session directory, no snapshots, nothing to continue
  later. See [sessions.md](sessions.md#ephemeral-sessions).

Snapshots cost time after every cell: about 20 ms for a list of a million ints (5 MB pickled) and 260 ms for ten
million (50 MB), measured on an M-series Mac ([architecture/repl.md](../architecture/repl.md#snapshots)). An unchanged
variable is pickled again to check it.

## Not yet

Old blobs are never pruned yet.
A fork (`/fork`) restores the variables and files of its fork point ([sessions.md](sessions.md#forks)).
