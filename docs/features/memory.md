# Memory

Makora forgets a session when it ends, unless something is saved. The agent saves claims as it works: facts about the
code it verified, decisions and why, your preferences. Each claim keeps the quote from the conversation it rests on and
the files it is about. A dream then relates new claims to older ones with a small local model, the dreamer: a claim
said again is merged, a reworded one becomes the newest wording, a changed decision marks the old one possibly
outdated, a real disagreement opens a conflict. Later sessions search memory from cells, and `/wiki-setup` renders it
into an Obsidian vault you can read.

Design and reasons: [apps/makora/docs/memory.md](../../apps/makora/docs/memory.md).

## Getting started

```sh
makora dream setup
```

It checks that [Ollama](https://ollama.com) 0.40 or newer answers at `memory.ollamaUrl`, pulls the dreamer and the
embedding model when they are missing (a few GB, once), labels one test pair, and says what it found. `/dream setup`
does the same in the TUI.

Then work as usual. To consolidate what sessions saved, run `/dream`, or set `memory.autoDream` to `true` and every
session close starts a consolidation in the background when saved claims wait for one. To turn sessions into claims without
saving by hand, set `memory.autoSweep` to `true`: a session close then starts a sweep of the project's changed sessions
when none started in the last 24 hours, so automatic sweeps spend at most `memory.dreamBudgetUsd` a day per project. A
due sweep goes first; the consolidation of what it made follows at a later close.

## Saving

The agent saves from a cell:

```python
await memory.save(
    "Dreams run in a detached worker so /dream returns at once.",
    kind="decision",                # "fact", "decision" or "preference"
    subject="Dreams",               # the wiki page it goes on; without one, its kind's page until a dream groups it
    scope="project",                # or "global": about you, in every project
    quote="run it as a background job, the TUI must not wait",   # exact text from this conversation
    files=["apps/makora/src/memory/dream.ts"],                     # repository-relative
    said_by_user=True,              # you stated it
    user_asked=False,               # you asked to remember it
)
```

| Field | Effect |
| --- | --- |
| `user_asked=True` | The claim is yours and `confirmed`; otherwise it is the agent's and `proposed` |
| `said_by_user=True` | The claim is marked "user said": a later claim the agent only observed can never replace it, only conflict with it |
| `quote` | Looked up in this session's turns, which are copied into memory first; found, it is the claim's evidence; not found, the claim is saved anyway with the quote marked missing |
| `files` | Anchored at the commit HEAD is at; a later dream checks whether that code changed |

The agent is told to save sparingly: your preferences, decisions with their reasons, non-obvious facts it verified;
never file contents or step-by-step progress. Ask it to remember something and it saves with `user_asked=True`.

A session's turns are copied into memory when it saves and when it closes, so quotes still resolve after `makora rm`.

## Dreaming

| Command | What it does |
| --- | --- |
| `/dream` | Consolidates the claims saved since the last dream, for the project of the session's directory, in the background |
| `/dream sweep` | Reads the project's recent sessions with two models and turns them into claims (the older dream) |
| `/dream setup` | Checks Ollama, pulls the dreamer and the embedding model, and tests the dreamer |
| `/dream status [id]` | The newest dream, or dream `id`: its state, its dreamer or sessions, spend, and its report |
| `/dream cancel [id]` | Stops the newest dream, or dream `id` |

The command line has the same: `makora dream`, `makora dream --sweep`, `makora dream setup`, `makora dream status
[id]`, `makora dream cancel [id]`.

A dream goes `pending`, `running`, then `completed`, `failed` or `canceled`. Only one runs at a time; `/dream` while one
runs says which. Its log is `~/.makora/memory/dreams/<id>.log`.

### A consolidation

For each claim not consolidated yet, oldest first:

1. **Candidates**: the four most similar older claims of the same project (or global ones) that are confirmed or
   proposed, compared by the embeddings of "subject: statement", at least 0.45 alike. Without Ollama embeddings, the
   ranking is by words and the report says so.
2. **Labels**: the dreamer reads each pair (the older claim, the new one, their kinds, dates and quotes) and answers
   one of `same`, `refines`, `updates`, `contradicts` or `distinct`. An answer that does not parse counts as
   `distinct` and is listed in the report.
3. **Decision**: every pair's label applies. A claim merges into at most one older claim, the strongest `same`
   (else `refines`); every older claim it updates or contradicts is changed with respect to the claim that stays live,
   the one it merged into or itself:

   | Label | What changes |
   | --- | --- |
   | `same` | The new claim is merged into the old one; the wiki shows the old one "confirmed N times", with both quotes |
   | `refines` | The new claim is merged into the old one; the wiki keeps the old claim's wording as the headline, adds a "newest wording" line, and folds the wordings in between |
   | `updates` | The old claim becomes `possibly-outdated`, pointing at the claim that stays live; both stay |
   | `contradicts` | A conflict is opened between the old claim and the claim that stays live; both stay |
   | all `distinct` | Nothing, except that a claim very close to another (0.75) moves to that claim's subject page |

   An observed claim never refines or updates a claim you said: that pair becomes a conflict. Said again and
   updating another, a claim is merged and the other one marked outdated: before, only the strongest label applied, so
   the update was lost.

Claims are never rewritten: a dream only sets how rows relate. Each claim's decision is saved as it is made, so a
canceled dream keeps what it finished and the next one continues.

The dream then checks code anchors: for each claim with files, `git log <commit>..HEAD -G<names>` over its files, with
the names the claim mentions (backticked spans, quoted phrases, `--flags`, camelCase, PascalCase and snake_case names).
A match flags the claim in the report and on its wiki page as "code changed since it was saved; check it". Its status
does not change: about one flag in eight is a false alarm.

### Escalation

Makora's dreamer tells changes apart worst: it labels most `updates` and `contradicts` pairs as something else. So
when its own odds give `updates` plus `contradicts` a chance of 2% or more, the pair is labelled again by the pstack
judge tier, and the judge's label stands. On makora's 352 test pairs (`makora dream bench`, Ollama 0.40) that sends 105
pairs on (30%) and holds 15 of the 20 real changes; the dreamer alone gets 4 of 15 updates and 2 of 5 contradictions. The judge's cost counts against `memory.dreamBudgetUsd`, and the dream's report lists
each escalated pair with both labels. `memory.escalate: false` turns it off; a dreamer that reports no odds (a model
`/model` lists) never escalates.

`makora dream bench <file> [--limit n] [--escalate]` measures this on labelled pairs in the dreamer's training format
(chat examples whose assistant reply names the relation): the dreamer's agreement, macro-F1 and recall per relation,
how many pairs its odds would escalate and how many real changes those hold, and with `--escalate` the same scores
with the judge tier on those pairs and what it cost.

### Choosing the dreamer

`memory.dreamModel` in `~/.makora/settings.json`:

| Value | Runs on |
| --- | --- |
| `"ollama/hf.co/the-Xy/makora-dreamer-1.7b-GGUF:Q8_0"` (default, recommended) | makora's dreamer, fine-tuned on this exact task, locally through Ollama: free, private, about 2 GB |
| `"ollama/<name>"` | Any Ollama model; it gets the same prompt, without thinking, at temperature 0 |
| `"<provider>/<modelId>"` | A model `/model` lists, such as `"anthropic/claude-haiku-4-5"`; its cost counts against `memory.dreamBudgetUsd` |

A general model was not trained on the labels, so it may judge pairs differently; `/dream setup` checks that it at
least answers in the asked form.

### A sweep

`/dream sweep` reads the sessions of this project that changed since the last sweep (at most 20, oldest first), cuts
their new turns into slices, notes each slice on the pstack `code` tier, and organizes the notes into operations on
memory on the `judge` tier. Every quote must appear in a turn it read, and a claim with no quote left is dropped. A
budget estimate over `memory.dreamBudgetUsd` fails it before any model call. Its report ends with lines suggested for
`AGENTS.md`, which you write.

## The brief

A session whose project has claims in memory starts with a short brief in its system prompt, so the model knows what
earlier sessions concluded without searching first:

```text
<memory_brief>
Memory from earlier sessions. A claim can be out of date: check it before you rely on it. `await memory.get(id)` gives
a claim's quotes and history, `await memory.search(query)` finds more.
For demo:
- Tests never touch the network. (fact, you said it; #3)
- Dreams run in a detached worker. (decision; #2)
About you:
- Answers are short. (preference, you said it; #4)
</memory_brief>
```

It lists at most 12 live claims of the project and your global ones: those you said or confirmed first, then
decisions, preferences and facts, within each the ones sessions read most in the last 90 days (by search or recall),
then the newest. Merged and possibly outdated claims are left out. It is read once per
session and working folder, so the prompt stays the same through the session; a claim saved meanwhile shows in the
next session. A home without a memory store gets no brief.

## Recall

Before each message you send, makora looks for claims that bear on it and places them just before the message, so the
model sees them without searching:

```text
[memory] Claims from earlier sessions that may bear on this message. A claim can be out of date: check it before you
rely on it.
- Run the tests with npm test before pushing. (fact; #13)
```

A claim counts only when it is close: near the message in meaning (embedding similarity 0.5 or more, when Ollama
embeddings exist), or sharing at least two words that carry meaning (filler such as "the", "should" or "how" does not
count). At most three, and none the brief already shows. The recall is stored in the transcript (the TUI shows it as
`memory · #13`), so a restart or a later request sees the same thing and the prompt cache holds; it is never copied back
into memory. A recalled claim counts as read, like a search result. Recall applies to what you type into the main
conversation; `memory.recall: false` turns it off.

## Unused claims

A claim an agent observed and nobody confirmed, older than 90 days, that no search or recall returned in 90 days, is
unused: it is left out of the brief and recall, but stays in search and the wiki, and a consolidation's report lists
it. What you said or confirmed never becomes unused. Nothing is deleted.

## Pointers

A claim saved with `files` is about those files. When a cell's `write()` or `edit()` changes one of them, the cell's
result names the claim, so the model checks it still holds:

```text
[memory] #4 (decision) is about cache.ts: The cache lives in ~/.cache/demo. Check it still holds after this change.
```

Each claim is named once per conversation. Files changed another way (a script, `bash()`) are not looked up. Pointers
follow `memory.recall`.

## Searching from cells

| Helper | What it returns |
| --- | --- |
| `await memory.search(query, limit=8, episodes=False)` | `{hits, note?}`, best first: the project's live claims and global ones that match by words and meaning; merged claims are left out (their claim is found); with `episodes=True` raw turns too. `note` says why vectors did not take part when they did not |
| `await memory.get(id)` | One claim: its statement, origin and source, every earlier version, its quotes with their sessions (missing ones marked), the claims merged into it, its anchors, and its disputes |

Every claim a search returns is logged, so a dream can tell which claims are read.

## The wiki

`/wiki-setup <vault> [folder]` points makora at an Obsidian vault and makes `<vault>/<folder>` (default `makora`), the
one folder makora writes into; then it renders. A vault path with spaces is quoted.

| `<vault>` is | Setup does |
| --- | --- |
| missing | creates it as a new vault; open it in Obsidian with "Open folder as vault" |
| a vault without the folder | creates the folder; nothing else in the vault is touched |
| already set up | nothing, and renders |
| holding the folder with notes makora did not write | refuses |
| a file, or not writable | refuses |

It warns when the vault has Bases turned off, and never edits the vault's `.obsidian` settings. Running it with
another folder name leaves the old folder in place and says so.

`/wiki` (and `makora wiki`) renders again; a completed dream renders too. A render writes only the pages whose content
changed and deletes pages whose claims are gone, so Obsidian re-indexes only those and keeps your tabs.

```text
<vault>/<folder>/
  index.md                every project, and claims that need a look (disputed, proposed, possibly outdated, code changed)
  <project>/index.md      the project's subjects
  <project>/<subject>.md  a subject's claims with their quotes, merges, links and disputes, then their History
  global/                 claims about you that hold in every project
  sessions/<id>.md        one session: when, and the claims it is evidence for; never the transcript
  bases/Subjects.base     subject pages by project, needing a look, recently changed
  bases/Sessions.base     sessions by date
```

A subject page keeps its file name when its title changes (the title is in `aliases`), so links from your own notes
keep working. Pages are generated: edit memory through the agent and dreams, not the pages; keep your own notes in
another folder.

## Embeddings

Search ranks by words (SQLite FTS5) and by meaning (sqlite-vec), fused by rank; the consolidation dream finds its
candidates by meaning. Meaning needs Ollama with an embedding model, which `makora dream setup` pulls:

```sh
ollama pull embeddinggemma-2
```

Without Ollama, search ranks by words alone and says so; a dream embeds what it could not the next time Ollama is up.
Changing `memory.embedModel` embeds everything again, since vectors of two models cannot be compared.

## Secrets

Memory keeps what the model and the transcript saw, and they never see a secret: a key in a session's turns (what you
typed, a cell's code, a command's output) is stored as `[REDACTED:<kind>]`, with the rules that mask REPL output
([repl.md](repl.md#secret-masking)). `memory.save` masks its statement, subject and quote, so a quote of a masked turn
still matches it, and the wiki masks every page again before writing it. A store kept from before masking, or under
older rules, is masked when it opens: once per set of rules, with the full-text indexes rebuilt and SQLite's
`secure_delete` on, so no raw secret stays in `memory.sqlite`.

## Where memory lives

`~/.makora/memory/memory.sqlite` holds everything; the wiki is rendered from it and never read back. It is made the
first time a session saves, closes, searches memory, or `/dream` runs. A store written by an older version of makora is
emptied and recreated. Every table, column and what a row is: [the schema](../../apps/makora/docs/memory.md#schema).
Settings are in [configuration.md](../reference/configuration.md#settingsjson-fields).

Not built yet: reading your own notes vault as a source, and dropping proposed claims whose quote was never found.
