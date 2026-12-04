# Memory architecture

Memory is what makora keeps across sessions of one project: the raw turns of past sessions (episodes) and what was
concluded from them (claims), in `~/.makora/memory/memory.sqlite`. This page is how it is built; what a user sees is
in [features/memory.md](../features/memory.md), and the full design, schema and decisions in
[apps/makora/docs/memory.md](../../apps/makora/docs/memory.md). The brief, recall, pointers, escalation and secret masking are ports
of [Ultron](https://github.com/alfredosdpiii/ultron-rs)'s memory design (MIT), rebuilt on makora's store.

## Data flow

```mermaid
flowchart LR
  S[(session.sqlite)] -->|ingest.ts: one episode per message, secrets masked| E[(episodes)]
  CELL["memory.save(...) in a cell"] -->|save.ts: claim and its quote| C[(claims)]
  E -->|dream-sweep.ts: analyzer per slice, organizer per dream| OPS[dream-ops.ts: checked operations]
  OPS --> C
  C -->|dream-consolidate.ts: each new claim against similar older ones| L{dreamer label}
  L -->|unrelated or supports, surely| C
  L -->|"chance of updates or contradicts above ESCALATE_AT (0.02)"| X[stronger model] --> C
  C --> B[brief.ts: section at session start]
  C --> R[recall.ts: makora.recall entry before a message]
  C --> P[pointers.ts: write and edit results name claims]
  C --> Q[search.ts: FTS5 and sqlite-vec]
  C --> W[wiki.ts: Obsidian pages]
  Q -->|reads| U[use.ts]
  R -->|reads| U
  U -->|ranks| B
```

Claims are never rewritten by a dream: a dream relates a new claim to older ones (supports, updates, contradicts,
unrelated) and every decision is in its report. Only `memory.save` writes a claim's text.

## A session's view of memory

| When | What the model gets | Code |
| --- | --- | --- |
| Session start | The brief: up to 12 live claims about the project and the user, ranked by how often sessions read them (90 days), deterministic, no model call | `brief.ts`, `use.ts` |
| Before each message you send | Recall: up to 3 claims that bear on the message (similarity at least 0.5, or two meaningful words in common), stored as a `makora.recall` entry just before the message | `recall.ts` |
| A cell writes or edits a file | Pointers: the cell's result names the claims about that file, once per claim and conversation, so the model checks they still hold | `pointers.ts`, `anchors.ts` |
| Any cell | `await memory.search(...)`, `memory.get(id)`, `memory.save(...)` | `tool.ts`, `search.ts`, `save.ts` |

Recall and the playbook router both write their entry before the message, each in its own submission: one commit
admits one submission, and an entry a crash leaves without its message only shows guidance. Neither is copied back
into memory by the next ingest, so memory never quotes itself as something the user said.

## Dreams

```mermaid
stateDiagram-v2
  [*] --> pending: /dream, makora dream, or the daily sweep
  pending --> running: detached worker (makora dream-worker)
  running --> completed: operations applied in one transaction
  running --> failed
  running --> canceled
  completed --> [*]
  failed --> [*]
  canceled --> [*]
```

A dream is an asynchronous job, as in Anthropic's Dreams API (`dream.ts`). A sweep reads recent transcripts; a
consolidation relates new claims to old ones with the local dreamer model (`dreamer.ts`). A pair whose summed chance of
`updates` or `contradicts` passes `ESCALATE_AT` (0.02) goes to a stronger model (`memory.escalate`, on by default,
counted against `memory.dreamBudgetUsd`): the dreamer alone mostly labels real changes as something else. `memory.autoSweep` (off by default) starts a sweep when a session closes, at most once a day.
`makora dream bench` measures the dreamer against labelled pairs (`bench.ts`).

## Secrets

Every turn is masked with the REPL's rules (`repl/secrets.ts`, ported from Ultron) before it becomes an episode, and
so is every claim, quote and wiki page. A store kept from before is masked once per version of the rules
(`SECRET_RULES_DIGEST`).

## Files

| File | Role |
| --- | --- |
| `store.ts` | The SQLite schema: episodes, claims with every version and their evidence, conflicts, the reads log |
| `ingest.ts`, `project.ts` | Copying a session's turns into episodes; one memory per repository, shared by clones and worktrees |
| `dream*.ts`, `dreamer.ts` | Dreams: sweep, consolidation, their prompts, setup of the local models |
| `brief.ts`, `recall.ts`, `pointers.ts`, `use.ts` | What a session is shown unasked |
| `search.ts`, `embed.ts`, `vec.ts` | Hybrid search: FTS5 words and sqlite-vec vectors from a local Ollama embedding model |
| `wiki.ts`, `wiki-setup.ts` | The Obsidian vault rendering |
