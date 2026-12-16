# Subagents

A subagent is a second agent the model starts from a Python cell. It works in its own git worktree, with its own
Python REPL and its own budget, while the parent goes on. Use one to review code without touching your tree, or to
work on a change in parallel and merge it when it is good. Internals: [architecture/subagents.md](../architecture/subagents.md).

## Start one from a cell

The model calls these helpers in its cells. You can ask for them in plain words ("review this in a subagent").

```python
await spawn(name, task, mode="write", ref=None, base=None, model=None, budget=None, checks=None, retry=0, todos=None)
await collect(names, timeout=None)       # wait inside the cell; records by name
await finish(status, summary, evidence=[...], changed_files=[...])   # in a child: its verdict, before its answer
await send(to, message)                  # a child, a sibling, "parent", or "all"
await merge(name)                        # a write child's branch into this tree
await stop(name)                         # end its work, keep its transcript and branch
await remove(name)                       # delete it and its children, and a merged branch
await agents.list(); await agents.get(name); await agents.recent(name, limit=6)
```

`spawn` returns the child's record at once and the child runs in the background. Calling `spawn` again with the same
name returns that child instead of starting a second one. A name uses lowercase letters, digits and dashes, and
`main`, `parent` and `all` are taken.

### A todo list for the child

`spawn(..., todos=[{"text": ..., "done_when": ...}])` starts the child with that todo list ([todos.md](todos.md)), and
its brief tells it to work through it. An item without `done_when` refuses the spawn. The child's record carries
`todos`: items done of all, and a line per item not done (`{"done": 1, "total": 2, "unfinished": ["t2 open: test it"]}`),
updated with each of its `todos` calls. A done child's result keeps the list as it ended, and `<agent_result>` reads
`todos 1/2 done; t2 open: test it`. `finish` tells the child what that line will say. Open items never refuse `finish`:
the host's checks stay the gate for `verified`. The dashboard shows `1/2` in the child's row and the line in its
inspector.

### Models

| `model=` | The child runs on |
| --- | --- |
| omitted | A copy of the parent's model and thinking level |
| `"code"`, `"judge"` | That pstack tier's model and thinking level from `/pstack`. A tier on the session model is the same as omitting `model=`; a tier whose model has no credentials falls back to it with a notice (`reviewer: the judge tier's model … has no credentials, so it runs on the session model`) |
| `"provider/modelId"` | That model, with the parent's thinking level; an unknown model is refused |

Any other word is refused (`Unknown model alias …`). The record's `model` is the model the child runs on, so the
dashboard shows the tier's model. Tiers are read at each spawn, so a change in `/pstack` applies to the next child
([skills.md](skills.md#pstack-model-roles)).

The model also has a second tool next to `python`: `wait_agents(names, policy="any"|"all")`. It ends the cell and parks
until one or all of the named children finish, or until a message for the model arrives. A parked wait holds no
process, so a session can wait for an hour without a running cell.

`wait_agents([])` names no child: it waits only for a message, which is how a turn waits for a background job or a
detached cell to end. In your own conversation, with nothing running (no subagent, no job, no detached cell) nothing
but you could end that wait, so it returns at once and says so instead of parking the turn until you type. A
subagent's own `[]` still parks: its parent, a sibling or you can message it.

### Example: code review

```python
await spawn("review-auth", "Review the changes in src/auth for bugs and run the auth tests. List each problem with file and line.", mode="review")
await spawn("review-api", "Check that every handler in src/api validates its input.", mode="review", ref="main")
```

The model then calls `wait_agents(["review-auth", "review-api"], policy="all")` and reads both reviews. A `review`
child gets a checkout detached at `ref` (default `HEAD`). It can run tests and scratch files there, and everything it
changes is thrown away with it.

### Example: a task on a branch

```python
await spawn("fix-db", "Fix the off-by-one in migrations/004.sql and add a test.", mode="write", base="main", budget={"usd": 2, "minutes": 30})
records = await collect(["fix-db"])
print(records["fix-db"]["state"]["result"]["diffStat"])
print(await merge("fix-db"))
```

A `write` child works on a new branch from `base` (default `HEAD`). When it finishes or is stopped, makora commits what
it left uncommitted to its branch, skipping the repository's hooks and commit signing, so a failing lint hook or a GPG
passphrase prompt cannot hold up or lose the work. Nothing reaches your tree until `merge`. `merge` returns
`{'merged': True, 'commit': '…'}`, or `{'conflicts': ['path', …]}` with your tree left as it was.

`merge` refuses with an error while your tree has a merge, cherry-pick, revert or rebase of your own in progress:
finish or abort it first. A merge that stops without conflicts, because your `pre-merge-commit` hook or commit signing
failed, is aborted and comes back as that error.

### Results

A child the model is not waiting for reports back by itself: its result arrives in the parent's transcript as a `↩`
row (`↩ fix-db · done`) and in the model's context as `<agent_result>`. A review child hands back its final answer. A
write child hands back its summary, its branch head and a diff stat. A stopped child reports why it stopped.

### Verdicts and host checks

A child ends with a verdict before its final answer, and makora checks it instead of trusting it (a port of Ultron's
checked sub-agent verdicts and host-run contracts):

```python
await finish("passed", "Fixed the off-by-one; tests pass.",
             evidence=[{"command": "pytest -q tests/test_db.py", "result": "12 passed"},
                       {"ref": "migrations/004.sql:7", "quote": "LIMIT 100"}],
             changed_files=["migrations/004.sql", "tests/test_db.py"])
```

`status` is `"passed"`, `"failed"` or `"partial"`. `"passed"` without evidence raises in the child's cell, and so does
`finish` in the root conversation. Calling it again replaces the verdict.

When the child ends, before its folder is deleted, makora compares `changed_files` with what its branch actually
changed, and runs the checks the parent gave `spawn`:

```python
await spawn("fix-db", "Fix the off-by-one in migrations/004.sql and add a test.", base="main",
            checks=[{"run": "pytest -q tests/test_db.py", "expect": {"exit": 0}, "timeout_s": 300},
                    {"changed_files_within": ["migrations/**", "tests/**"]},
                    {"no_new_dependencies": True},
                    {"files_exist": ["tests/test_db.py"]}])
```

| Check | Passes when |
| --- | --- |
| `{"run": cmd, "expect": ...}` | The command, run in the child's folder like the setup command (no provider credentials, `timeout_s`, 120 by default), exits as expected: `{"exit": N}` (0 by default), `{"stdout_contains": s}` or `"fail"` |
| `{"changed_files_within": [globs]}` | Every changed file matches a glob (`**` crosses folders, a trailing `/` means everything below) |
| `{"no_new_dependencies": True}` | No manifest or lockfile changed (`package.json`, lockfiles, `pyproject.toml`, `Cargo.toml`, `go.mod` and the like) |
| `{"files_exist": [paths]}` | Each path exists in the child's folder |

At most 16 checks; a malformed one is refused when `spawn` is called. `stdout_contains` searches all of the command's
output as it comes, not only the tail a failure shows. A failure shows the output's last lines, secrets masked as in a
cell. A command that exits leaving a process behind (a server started with `&`) is judged by its exit, and the process
is killed, as are any a setup command leaves.

With `retry=N` (1 to 3; it needs checks), a child whose checks failed is not reported yet: the host runs it again with
the failures as its next input, from makora, in its own worktree on its branch:

```text
<checks_failed attempt="1" of="3">
The host ran your checks on your work and these failed:
- run `pytest -q tests/test_db.py` (expect exit 0): exit 1, expected 0; last output: ...
Fix what they show, check it yourself, then call `finish(...)` again and give your final answer.
</checks_failed>
```

It gets its time limit again for each run, and its spend in `usd` counts across runs. The parent gets one result at the
end, `check: verified on attempt 2` or `check: checks failed after 3 attempts`. Only failed checks are retried: a
contradicted or unverified claim, or a stopped child, is reported at once, and so is one that spent its `usd` budget
(`check: checks failed; not retried: it spent $0.0597 of its $0.05 budget`); a child stopped during a retry says
which run it was on (`stopped: time ... (attempt 2, after its checks failed)`). The outcome is in the child's result, in
`<agent_result>` and in the dashboard's inspector:

| Outcome | Means |
| --- | --- |
| `verified` | Every check passed and every claimed file changed |
| `contradicted` | It claimed files its branch did not change (listed as "claimed but not changed") |
| `unverified` | It never called `finish`, or there was nothing to compare against |
| `checks_failed` | A check failed; each failure is named with its evidence (exit code, last output lines, offending files) |

Files it changed but did not claim are listed as "changed but not claimed", for information. Trust a child's claim
only when the outcome is `verified`.

## Budgets

`budget={"usd": ..., "minutes": ...}` sets limits. Each is optional, and a child with neither has no limit.

| Limit | When it is reached |
| --- | --- |
| `usd` | Spend is checked after each tool round; past the budget the child stops with `cost` |
| `minutes` | The child stops with `time` |

A stopped child keeps its budget when something wakes it:

- **Cost.** A child stopped for `cost`, or one whose spend has reached its `usd`, takes no more input. A message or
  typed text to it is refused with an error, because each wake spends at least one more model request.
- **Time.** A child stopped for `time` wakes only for its parent or for you typing into it. Its parent or you decide
  that it may go on; a sibling's message is refused.

Every run of a child, the first and each one a message or your typing starts, gets the whole of its `minutes`. Spend in
`usd` counts every run together.

At most 4 children run at once per session (`agents.maxRunning` in `settings.json`). Others wait as `queued`, and so
does a finished child woken by a message or by your typing: it runs once a slot frees up. A child may spawn children of
its own; a grandchild may not. A child that waits for its own children (`wait_agents` or `collect`) gives its slot to
them meanwhile, so even with `maxRunning` at 1 its grandchild runs. When its wait is over it needs a slot again before
it goes on, and it gets the next free one before any child that has not started yet. It still shows as running.

## Messaging

`await send(to, message)` reaches the sender's parent (`"parent"`), a sibling or a child by name, or all of them
(`"all"`). A running receiver gets the message during its current run. A finished one is woken by it: it waits as
`queued` for a running slot, then runs again with its transcript and its restored variables, unless its budget keeps it
stopped ([Budgets](#budgets)). A parent parked in `wait_agents` gets the message as the result of the wait. Messages
show in the receiver's transcript as `↩ message from <name> (<relationship>)`.

Limits: 16,384 characters per message, 20 pending messages per receiver, and 3 messages per sender, then one more each
second. A message to a queued or removed child is refused with an error, a woken one waiting for its slot included.

## The dashboard

Ctrl+A opens the agents dashboard: every agent of the session, what it is doing, what it costs, how much budget is
left and what it changed. A 90-column terminal with the fake model, after the reviewers finished:

```text
Agents · 1 running · 1 waiting on you · 3 done                         $0.25 · 15 req · 7s
──────────────────────────────────────────────────────────────────────────────────────────
 RUNNING
 ⠇ sleeper         review @b6cda33                 faux-1     ▰▱▱▱▱ $0.04   5s     cell 1

 WAITING ON YOU
 ◌ writer          write  makora/writer-d5e259-43  faux-1     ▰▱▱▱▱ $0.05   5s

 DONE
 ✓ main            main   main                     faux-1           $0.06   6s
▌✓   reviewer-a    review @b6cda33                 faux-1     ▰▱▱▱▱ $0.05   4s
 ✓   reviewer-b    review @b6cda33                 faux-1     ▰▱▱▱▱ $0.05   4s
──────────────────────────────────────────────────────────────────────────────────────────
reviewer-a · review · @b6cda33 from HEAD
task   steady
model  faux/faux-1
kernel none

cost   $0.05 / no limit
time   4s / 5m00s
turns  3 / 50

RECENT CELLS
✓ cell 1 print((await bash("sleep 3; echo slept")).output.strip())
✓ cell 2 print("README:", open("README.md").read().strip())

WORKTREE
+0 −0 · 0 files against b6cda33
```

- **Sections.** RUNNING holds running agents and queued ones (`queued`). WAITING ON YOU holds finished write agents
  whose branch is not merged yet. DONE holds finished reviews, merged and stopped agents. The main conversation and
  forks are under RUNNING while they have a run and under DONE otherwise. Removed agents are not listed.
- **Rows.** A state glyph (a spinner while running, `◌` queued or waiting on you, `✓` done, `✗` stopped), the name
  indented under its parent, the mode (`write`, `review`, `fork`, `main`), the branch or `@<short commit>`, the
  model, a 5-cell budget bar, the cost, the time worked, and the cell running now. The bar measures cost against
  `usd`, else time against `minutes`, else turns.
- **Inspector.** The selected agent's name, mode and where it started; its task; its kernel (`running`, `restored`,
  `dead` or `none`, with variables and the last snapshot cell); cost, time and turns as `used / limit`; its last 3
  cells; its last messages (`from → to: text`); its worktree's changes against its base (`+N −M · K files`) and path;
  its result when done, or why it stopped.
- **Narrow terminals.** Below 100 columns the inspector goes under the list, and the list takes at most half the
  screen.
- **Scrolling.** With more agents than fit, the list scrolls by the least that keeps the selected row on screen. The
  title of the section at the top stays visible, and `↑ N more` and `↓ N more` count the agents scrolled away. After a
  resize the list keeps the selected row in view and fills the rows it gained.

The dashboard reads the agents again every second, so rows change while you watch. After `m`, `s` or `x` it reads them
once more before the hint row shows the outcome, so `Removed reviewer-a.` never stands next to a row of reviewer-a.

| Key | Does |
| --- | --- |
| ↑ ↓ | Select |
| Enter | Open the agent in the main screen. The top bar shows `viewing <name> · <mode> · <branch> · esc back to main`, and what you type goes to that agent: a running one gets it during its run, a finished one queues for a slot and runs again |
| `d` | The diff view on the agent's worktree, starting on a `vs base <commit>` tab of everything it changed since it started; Esc returns to the dashboard. A settled agent has no folder to show: the hint row names its branch |
| `m` | Merge a finished write agent into its parent's folder, after a confirmation; the hint row shows the merge commit or the conflicting paths |
| `s` | Stop a running or queued agent, after a confirmation; it keeps its transcript, and a write agent its work on its branch; its worktree folder is deleted |
| `x` | Remove an agent and its children, after a confirmation that says what is kept and what is lost. A review checkout goes with anything changed in it. An unmerged write branch is kept with all its work, because makora commits what is uncommitted first; only the worktree folder and the files git ignores there go. A merged branch goes with its worktree. On a fork, removes the fork as before |
| Esc | Back to the main screen |

In an opened agent, Esc returns to the main conversation and Ctrl+C stops the agent's run.

## Where worktrees live, and why

| Mode | Where | Why there |
| --- | --- | --- |
| `review` | `<temp folder>/makora-worktrees/<repo>-<hash>/<session>/<conversation>/` | A review checkout is thrown away anyway, so losing it on a reboot costs nothing. A checkout deleted while it is still needed comes back before the child's next cell |
| `write` | `~/.makora/worktrees/<repo>-<hash>/<session>/<conversation>/`, branch `makora/<name>-<session>-<conversation>` | Unmerged work has to survive a reboot |

Both roots can be changed in `settings.json` (`worktrees.review`, `worktrees.write`). Worktrees live outside the
repository, so tools that walk the project (tsc, biome, test globs, `rg`) never wander into a child's checkout.

### A finished child's folder is deleted

When a child's run ends (done, stopped, or out of budget), makora commits what a write child left uncommitted to its
branch and then deletes the worktree folder, build output and `node_modules` included. The branch and the record stay:
`merge(name)` runs in the parent's folder and needs only the branch, and the work can be read with
`git diff <base>..<branch>` or `git show <branch>:<path>`. A review checkout is thrown away. Without this, finished
children's folders piled up: three merged children of an Android repository kept 7.8 GB.

A message to a finished child, or anything you type into it, brings the folder back before its next cell: a write
worktree on its branch, a review checkout at its commit, with the approved setup command run in it again. A setup
command that is not approved yet is not asked about then; a failing one fails that cell, and the next cell runs.
A folder that cannot be deleted stays, with a notice; `remove(name)` or `makora rm` deletes it later.

A fresh worktree has no `node_modules` or untracked files such as `.env`. Set a setup command in the repository's
`.makora/settings.json`, for example `{ "worktreeSetup": "npm ci --ignore-scripts" }`. It runs with `sh -c` in each new
worktree before the child starts, and its output shows at the top of the child's transcript. A command that fails,
runs longer than `agents.setupTimeoutMinutes` (default 10), or is still running when you stop or remove the child is
killed with everything it started, and the child stops with `error`.

### The setup command is code from the repository

`.makora/settings.json` belongs to the repository, so a repository you cloned decides what its `worktreeSetup` runs. A
command runs only once you approved that exact command for that repository:

- **Asking.** The first time a child needs a command you have not approved, the TUI shows it in a dialog. "Approve and
  run it" stores the repository's path and the command's SHA-256 in `agents.approvedSetups` of `~/.makora/settings.json`,
  and makora does not ask again for that repository until the command changes. Cancel skips it until makora exits.
- **Skipping.** Print mode cannot ask, so it skips a command that is not approved, as the TUI does after Cancel. The
  child starts without it, its brief says so, and a notice in its transcript and in its parent's names the command and
  the settings entry that approves it, for example
  `{"repository":"/home/me/src/app","sha256":"9f2c…"}`.
- **Environment.** An approved command runs as you, in the worktree, with makora's environment minus provider
  credentials: variables ending in `_API_KEY`, `_TOKEN` or `_SECRET`, and the AWS, Google and Anthropic credential
  variables pi-ai reads. Approving a command trusts it with everything else your user can reach.

Outside a git repository, a child shares its parent's folder and its changes land there directly.

## After a crash

Children belong to the conversation, not to the cell that spawned them. After `kill -9` and `makora --continue`,
running children continue, nothing they finished runs again, and their variables come back from snapshots on their next
cell. See [sessions.md](sessions.md).
