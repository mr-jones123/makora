# makora

A durable, self-evolving agent harness for long-running tasks.

makora runs an agent whose one tool is a persistent Python REPL. Every step is committed by
[pi-durable](packages/durable) before it is shown, so a crash, a `kill -9` or a reboot resumes the session where it
stopped, with the REPL's variables and files restored. The agent can start subagents for tasks and code review, each in
its own git worktree with its own REPL and budget. The long-term goal is a harness that improves its own prompts, skills
and extensions while it works, keeping only changes that pass an evaluation (see [docs/vision.md](docs/vision.md)).

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mr-jones123/makora/main/apps/makora/install.sh | sh
```

The installer downloads the newest `makora-v*` release, checks its sha256, and links `~/.local/bin/makora`. It needs
Node 22.19+ and [uv](https://docs.astral.sh/uv/) (or Python 3.11+). `makora update` updates it;
`sh -s -- --uninstall` removes it and keeps your sessions and settings in `~/.makora`.

```sh
makora                  # new session in the current directory
makora --continue       # latest session of this directory
makora -p "<prompt>"    # print mode
```

Then `/login` to connect a provider. Details: [getting started](docs/getting-started.md).

## What it does

| Feature | What you get |
| --- | --- |
| Durable sessions | SQLite sessions that resume after any crash; one writer per session; `--ephemeral` for none. [sessions](docs/features/sessions.md) |
| Python REPL | The model works in a persistent kernel: `read`, `write`, `edit`, `bash`, `llm` from cells; variables and a git tree saved after each cell. [repl](docs/features/repl.md) |
| Detached cells | A cell still running after 10 s lets go of the turn and runs on; the next cells run in a side kernel whose changes merge back. [repl](docs/features/repl.md#detached-cells) |
| Subagents | `spawn(name, task, mode="write" \| "review")`: own worktree, REPL and budget; messaging; `wait_agents`; work returns only through `merge`; a child's `finish(...)` verdict is checked against its branch, `checks=` run host-side, and `retry=N` (up to 3) sends the failures back to the child. [subagents](docs/features/subagents.md) |
| Background jobs | A `bash()` command still running after 30 s runs on as the result's `.job`, in its own color in the jobs panel; a `<job_result>` message arrives when it ends, and a message from you ends any wait on it. [repl](docs/features/repl.md#background-jobs) |
| Guards | [Loki](https://github.com/alfredosdpiii/loki) checks the agent's writes and shell writes in repositories with a Loki policy; secrets in cell output are masked. [repl](docs/features/repl.md#loki-checks) |
| `makora usage` | A session's turns, cells, subagents, tokens and cost per model, guards and jobs; `/usage` in the TUI. [cli](docs/reference/cli.md) |
| Agents dashboard | Ctrl+A: every agent's state, budget, cells, messages and changes; open, diff, merge, stop, remove. [tui](docs/features/tui.md) |
| `/fork` and `/diff` | Fork a conversation at an earlier point, with that point's variables and files; review changes by tab. [diff](docs/features/diff.md) |
| Aside thread | `/btw` opens a read-only thread beside the work; Ctrl+T sends its answer back. [tui](docs/features/tui.md#aside-thread) |
| `/quiz` | A self-scoring HTML quiz on what a session built and decided, with annotated diffs. [quiz](docs/features/quiz.md) |
| Memory | `/dream` turns a project's sessions into claims with quoted evidence; each session starts with a brief of them, each message you send brings the claims that bear on it, and writing a file names the claims about it; `memory.search` from cells; secrets never enter memory; `/wiki-setup` renders it into an Obsidian vault. [memory](docs/features/memory.md) |
| Skills | pstack and no-mistakes bundled, used by need: the prompt indexes makora's own skills for the model to use on its own, and a request for engineering work opens with the playbook that fits it (bug fix, feature, refactoring, investigation, ...). The slash menu lists commands only; `/pstack` picks the code and judge models. [skills](docs/features/skills.md) |
| Accounts | Several provider logins, including Claude Pro/Max, switched with `/accounts`. [accounts](docs/features/accounts.md) |

### See it

Recorded from makora on DeepSeek V4.1 Flash with `docs/demos/record.sh`.

| | |
| --- | --- |
| ![Background jobs](docs/demos/jobs.gif) | ![Detached cells and the side kernel](docs/demos/detach.gif) |
| Background jobs, each in its own color | A detached cell; the next one runs in a side kernel |
| ![A message ends a wait](docs/demos/steer.gif) | ![Aside thread](docs/demos/aside.gif) |
| Your message ends a wait; the job runs on | `/btw` aside thread, Ctrl+T sends back |
| ![Agents dashboard](docs/demos/agents.gif) | ![Diff view](docs/demos/diff.gif) |
| Ctrl+A agents dashboard | Ctrl+G diff view |

## How it fits together

```mermaid
flowchart TB
  You[you] -->|message| S[session]
  subgraph before[before the model sees the message]
    S --> PB[playbook router: the playbook that fits]
    S --> RC[memory recall: claims that bear on it]
    BR[prompt: memory brief and skill index]
  end
  PB --> H[Durable harness]
  RC --> H
  BR --> H
  H <--> LLM[model]
  H -->|python tool| K[Python kernel]
  subgraph tools[what a cell can do]
    K -->|"write / edit / bash"| G{Loki checks}
    G -->|allowed| FS[project files and shell]
    K -->|"bash past 30 s"| J[background job]
    K -->|spawn| A[subagent: own worktree, REPL, budget]
  end
  J -->|job_result| H
  A -->|"verdict, checks, retry"| H
  H --> DB[(session.sqlite)]
  DB -->|ingest, dream| MEM[(memory)]
  MEM -.-> BR
  MEM -.-> RC
```

Each piece has its page: [runtime](docs/architecture/runtime.md#a-messages-path), [REPL, jobs and Loki](docs/architecture/repl.md),
[subagents](docs/architecture/subagents.md#judging-a-finished-child), [memory](docs/architecture/memory.md) and
[skills](docs/architecture/skills-pipeline.md#at-run-time-the-skill-index-and-the-playbook-router).

## Docs

[docs/](docs/README.md) is the source of truth: [vision](docs/vision.md), [roadmap](docs/roadmap.md),
[architecture](docs/architecture/overview.md), [CLI](docs/reference/cli.md),
[configuration](docs/reference/configuration.md) and every [decision](docs/decisions.md) with its reason.

## Develop

```sh
npm install --ignore-scripts
npm run hydrate:model-data   # the model catalog, from the pinned snapshot; no network
cd apps/makora
npm start               # the TUI from source
npm run check           # lint and types
```

Tests, releases and CI: [docs/development.md](docs/development.md). Commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/); `fix` and `feat` on makora's code drive its version
through a release PR.

## Built on pi

makora started from [earendil-works/pi](https://github.com/earendil-works/pi) and is now its own repository. makora
lives in [`apps/makora`](apps/makora) and uses pi's packages, kept in this repository: [`packages/durable`](packages/durable)
(sessions and tasks), [`packages/ai`](packages/ai) (providers and login), [`packages/tui`](packages/tui),
[`packages/chord`](packages/chord) and [`packages/schema`](packages/schema). Releases bundle makora with these
packages as they are here, so changes made here ship with it. Fixes from pi are brought in by hand (see
[development](docs/development.md#bringing-in-changes-from-pi)); pi's own README and docs are in
[`packages/coding-agent`](packages/coding-agent).

## Credits

makora's design draws on [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) by
[Prime Intellect](https://primeintellect.ai) (MIT): a self-improving RLM harness whose agent works in a persistent
Python REPL. The REPL-first agent, the self-improving harness as a goal, and the subagent messaging rules and limits
follow Prime Agent; makora's differences (Durable sessions, per-cell snapshots, worktree subagents, evaluated
self-evolution) are explained in [docs/vision.md](docs/vision.md) and [docs/decisions.md](docs/decisions.md).

The runtime, providers and TUI come from [pi](https://github.com/earendil-works/pi) by Mario Zechner and
contributors (MIT).

Several guards and tools come from [Ultron](https://github.com/alfredosdpiii/ultron-rs) (MIT), a fork of pi whose agent
also works in a persistent Python REPL: Loki checks on the REPL's writes, secret masking of cell output (its rules,
`secret-patterns.json`, are ported unchanged), background jobs for long commands, checked subagent verdicts with
host-run checks, and the session usage report. The checks themselves are [Loki](https://github.com/alfredosdpiii/loki)'s
(MIT): makora runs its `loki` CLI on the agent's writes, following Loki's own pi shim, and in CI. From Ultron too:
memory's session brief, recall before each message, pointers on writes, dreamer escalation and keeping secrets out of
memory; the skill index and the keyword playbook router (Ultron's `playbook_route.rs` routes); retries after failed
checks; and the way makora verifies itself, with TLA+ specs checked by everystate and STITCH++ fuzzing harnesses. See
[docs/decisions.md](docs/decisions.md) for what each port changed.

## License

MIT, as pi: see [LICENSE](LICENSE). Bundled skills keep their own licenses, listed in each release's `NOTICE`.
