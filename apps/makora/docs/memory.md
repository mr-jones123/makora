# Memory

Design for makora's memory: what it stores, how sessions save claims and a dream relates them, and how that knowledge
becomes an Obsidian wiki. What is built is described as built, with its code in `apps/makora/src/memory/`; what is
not is listed under "Not built yet". Using it: [docs/features/memory.md](../../../docs/features/memory.md).

## Problem

A makora session forgets everything when it ends. The only thing that crosses sessions is `AGENTS.md`, and only
because a person writes it. Example: one session finds that a snapshot can split a shared object
(`snapshot.py` stops its sharing walk at 2,000,000 objects). The next session starts with no idea, and finds it
again or not at all.

The design follows Anthropic's "The components of agent memory": keep raw transcripts as ground truth, and let a
background pass ("dreaming") consolidate them, check notes against the transcripts, and build a representation a
person and a model can navigate. Two findings from that article shape every choice below:

- Storing everything loses. A model that saved every encounter wrote 413 files across 225 folders and made less
  progress than one that kept nine files; the big store went stale faster than it was read.
- Several writers on one shared page lose facts. A shared contract table kept 41 of 57 terms; one writer per
  page, quoting sources, kept 57 of 57.

## Decided

### Stores

`<home>/memory/memory.sqlite` is the source of truth. The wiki is generated from it and never read back.

Two kinds of memory:

- **Episodic**: the text of each turn, copied out of each session's `session.sqlite` when the session saves a claim,
  when it closes, and when a sweep reads it. Append-only and never edited. It is copied rather than referenced, so
  evidence still resolves after `makora rm` deletes the session, and so the vector index has text to embed.
- **Semantic**: claims about projects and the user (facts, decisions, preferences), each with its version
  history, the evidence behind it, and the files it is about.

Saving owns a claim's text; a dream only sets relations between rows. The agent saves a claim with `memory.save` in a
cell, with a quote from the conversation and the files it is about. The consolidation dream then relates it to older
claims (merged into one, marking one possibly outdated, a conflict), and never rewrites a statement. Example: the agent
saved "The cache lives in ~/.cache/demo." in one session and "The cache is kept in ~/.cache/demo." in the next; the
dreamer labels the pair `same`, the second row gets `merged_into` the first and keeps its own quote, and the wiki
shows one claim, "confirmed once", with both quotes.

No procedural memory: standards and procedures stay in `AGENTS.md`, which every session already loads and the
user already writes. A dream may suggest an `AGENTS.md` line in its report; it never edits the file.

No knowledge graph and no separate timeline: links between claims cover what a graph would, and claim versions
are the timeline.

### Schema

`apps/makora/src/memory/store.ts` creates every table. Times are milliseconds since the epoch; → marks a column that
names a row of another table. Each example is from a fake dream over one message, "We keep the cache in
~/.cache/demo and never in the repo."

How the tables connect: an episode backs a version's evidence, a version belongs to a claim, and a claim sits under a
subject, which is a wiki page; an anchor ties a claim to a file at a commit. Nothing edits an episode; saves and sweeps
add claims, versions and evidence, and a consolidation sets relations between claims, so every claim traces back to
the turn it came from.

`meta`'s `schema` key holds the schema version (`SCHEMA_VERSION` in `store.ts`). Opening a store with another one drops
every table and creates them again, empty: memory keeps no migrations.

#### `projects`: one row per repository

| Column | Meaning |
| --- | --- |
| `id` | Primary key: the git remote as `host/owner/repo`, else `commit:<first commit>`, else `dir:<folder>` |
| `name` | The project's folder name in the wiki |

Example: `github.com/me/demo`, `demo`.

#### `sessions`: one row per session a dream has read

| Column | Meaning |
| --- | --- |
| `id` | Primary key: the makora session id |
| `project` | → `projects` |
| `title`, `cwd` | From the session's `meta.json` |
| `created_at`, `updated_at` | From the session |
| `dreamed_through` | The session's `updated_at` when a sweep last read it; a later update makes it due again |
| `dreamed_episode` | The last episode a sweep read; the next sweep reads only those after it |

Example: `01a1ecc2…`, `github.com/me/demo`, its title, `/…/repo`, `dreamed_episode` 2.

#### `episodes`: one row per message of a session, never edited

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `session` | → `sessions` |
| `conversation`, `entry` | Where the message is in the session; unique together with `session`, since every session numbers both from 1 |
| `role` | `user`, `assistant` or `tool` |
| `text` | The message; a tool call reads `→ python` and its code, and a long tool result is cut in the middle |
| `hash` | sha256 of `text` |

Example: `1`, the session, `1`, `7`, `user`, "We keep the cache in ~/.cache/demo and never in the repo.", `510da24c…`.

#### `subjects`: one row per wiki page

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `project` | → `projects`; empty for a global subject |
| `key` | The page's file name; never changes; unique per project |
| `title` | The page's title; may change, and goes into the page's `aliases` |

Example: `1`, `github.com/me/demo`, `what-the-user-asked`, "What the user asked".

#### `claims`: one row per claim, as it stands now

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `project` | → `projects`; empty for a claim about the user in every project |
| `subject` | → `subjects` |
| `kind` | `fact`, `decision` or `preference` |
| `statement` | Its current wording; a save's wording is never changed |
| `status` | `proposed`, `confirmed`, `disputed`, `superseded`, `merged` or `possibly-outdated` |
| `origin` | `user` (the user asked to remember it), `agent` (the agent saved it) or `dream` (a sweep wrote it) |
| `source` | `user` (the user said it) or `observed`; an observed claim never refines or updates a user one |
| `session` | The session that saved it; empty for a sweep's claim |
| `superseded_by` | → `claims`: the claim that replaced it, or for a `possibly-outdated` one the claim that updated it |
| `merged_into`, `merge_kind` | → `claims` and `same` or `refines`: the older claim this one was merged into, and how |
| `consolidated_at` | When a consolidation decided about it; empty until then |
| `created_at`, `updated_at`, `checked_at` | When it was made, last changed, and last checked against a transcript |

Example: `2`, `github.com/me/demo`, subject `1`, `decision`, "The cache is kept in ~/.cache/demo.", `merged`, `agent`,
`user`, its session, merged into `1` as `same`.

#### `anchors`: one row per file a claim is about

| Column | Meaning |
| --- | --- |
| `claim` | → `claims` |
| `path` | Repository-relative, as saved; with `claim` the key |
| `commit` | HEAD of the repository when the claim was saved; empty outside git, and then never checked |
| `changed_by` | The commit a dream found changing a line that names what the claim names; empty while none |

Example: claim `2`, `apps/makora/src/memory/dream.ts`, `6a118010…`, empty.

#### `claim_versions`: one row per wording a claim has had

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `claim` | → `claims` |
| `statement`, `status` | That version's wording and status |
| `valid_from`, `valid_to` | When it held in the world |
| `recorded_at`, `retracted_at` | When memory took it in and let it go; the current version has no `retracted_at` |
| `dream` | → `dreams`: the dream that wrote it |
| `prompt_version` | The dream prompts that wrote it, such as `memory-1` |

Example: `1`, claim `1`, its wording, `confirmed`, dream `1`, `memory-1`.

#### `evidence`: one row per quote backing a version

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `version` | → `claim_versions` |
| `episode` | → `episodes`; empty when a save could not find the quote in its session (the quote is missing) |
| `quote` | The exact text, checked to appear in that episode |
| `polarity` | `supports`, `contradicts` or `mentions` |

Example: `1`, version `1`, episode `1`, "We keep the cache in ~/.cache/demo and never in the repo.", `supports`.

#### `conflicts`: one row per pair of claims that disagree

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `claim`, `other` | → `claims` |
| `reason` | Why they disagree |
| `status` | `open`, `resolved` or `ignored` |
| `created_at`, `resolved_at` | |

Example: claims `3` and `5`, "two cache locations", `open`.

#### `links`: one row per relation between two claims

| Column | Meaning |
| --- | --- |
| `from_claim`, `to_claim` | → `claims` |
| `relation` | Such as "caused by" or "part of"; the three columns are the key |

Example: `3`, `5`, "part of".

#### `dreams`: one row per dream

| Column | Meaning |
| --- | --- |
| `id` | Primary key |
| `status` | `pending`, `running`, `completed`, `failed` or `canceled` |
| `kind` | `consolidate` or `sweep` |
| `model` | A consolidation's dreamer, as `memory.dreamModel` names it |
| `project`, `cwd` | What it dreams about, and where it was started |
| `sessions` | JSON list of the session ids it read |
| `budget_usd`, `cost_usd`, `input_tokens`, `output_tokens` | Its budget and what it spent |
| `staged` | JSON of its checked operations and what was dropped, kept also when it fails |
| `report`, `error` | What it did, or why it failed |
| `pid`, `cancel_requested` | Its worker process, and whether `/dream cancel` asked it to stop |
| `created_at`, `started_at`, `ended_at` | |

Example: `1`, `completed`, `github.com/me/demo`, `["01a1ecc2…"]`, budget 2, spent 0.0055, 1,031 and 163 tokens,
"Read 1 session(s) in 1 slice(s); 1 notes…".

#### `reads`: one row per claim a search returned

| Column | Meaning |
| --- | --- |
| `claim` | → `claims` |
| `at` | When the search returned it |

#### `wiki_pages`: one row per page written

| Column | Meaning |
| --- | --- |
| `root`, `path` | The wiki folder and the page in it; the key |
| `hash` | sha256 of what was written |

Example: `/…/vault/makora`, `.makora-wiki`, `fdb147e4…`; one row per page.

#### `meta`: one row per setting of the database

| Column | Meaning |
| --- | --- |
| `key`, `value` | `schema`: the schema version; `vectors`: the model and size of the stored vectors, such as `embeddinggemma-2:768` |

#### Secrets

Every text column that holds what a session said, or what was derived from it, is masked with the REPL's
`SecretMasker`: episodes at ingest, a claim's statement, subject and quote in `saveClaim`, and each wiki page in
`renderWiki`. `openMemory` masks rows kept from before (`sessions.title`, `episodes.text`, `subjects.title`,
`claims.statement`, `claim_versions.statement`, `evidence.quote`, `conflicts.reason`, `dreams.report`,
`dreams.staged`) once per `SECRET_RULES_DIGEST`, recorded in `meta` under `masked`: in one transaction with
`secure_delete` on, rebuilding `episodes_fts` and `claims_fts` (FTS5 keeps a changed row's old tokens until its
segments merge), then `wal_checkpoint(TRUNCATE)`. Embeddings of the old text are left: they cannot be read back as
text. A dream's models only see masked episodes.

### Search indexes

| Table | Columns |
| --- | --- |
| `episodes_fts`, `claims_fts` | FTS5 over `text` and `statement`; the row id is the episode's or the claim's, kept by triggers |
| `episodes_vec`, `claims_vec` | sqlite-vec: `episode` or `claim` (the id) and `embedding float[<size>]`, compared by cosine distance; made at the first embedding and emptied when the model changes. A claim's vector is of "<subject title>: <statement>" |

Kinds: `fact`, `decision`, `preference`. Statuses: `proposed`, `confirmed`, `disputed`, `superseded`, `merged`,
`possibly-outdated`.

Trust order, highest first: the user's own notes, code at a commit, a transcript, the model's inference. A dream
never overwrites a higher-trust claim with a lower-trust one; it opens a conflict instead.

### Search

Hybrid retrieval: FTS5 for words, sqlite-vec for meaning, fused by rank (reciprocal rank fusion), filtered by
project and status.

Embeddings come from Ollama, locally. memorantado's default embedding hashes words into 64 slots, which is word
matching in vector form, and its SQLite path scans only the newest 5000 rows per search (its own benchmark found
0 of 3 planted facts among the oldest rows). A `vec0` table searches every row, so neither limit applies.

The model reads memory through tools (`memory.search`, `memory.get`) and writes it with `memory.save`. Each read is logged in `reads`; a search leaves out merged claims, whose claim it finds instead.

### Brief

`memoryBrief` (`src/memory/brief.ts`) ranks the live claims (`confirmed` or `proposed`) of the session's project and the
global ones: the user's first (`source = 'user'` or `confirmed`), then by kind (decision, preference, fact), then newest;
it keeps 12 and renders them with their ids under "For <project>" and "About you". The `memory_brief` prompt section
reads it once per session and working folder (`sessionBriefs`), and only when `memory.sqlite` exists. No model writes
it: the claims are already the distilled form, and ranking is free and testable.

### Recall

`session.submit` on the root conversation calls `recallClaims` (`src/memory/recall.ts`) with the user's text: live
claims of the project and global ones near it in meaning (`1 - vec_distance_cosine >= 0.5`, only when claims have
vectors of the configured model and Ollama embeds the message) or sharing two or more meaningful words (a word of three
letters or more outside a filler list, counted over the claim's subject and statement), meaning first, at most three,
without the brief's claims. The result is a `makora.recall` write submission, then the input: two submissions, since a
commit admits one. Its model message is a user message, so the request carries it; `ingest` skips the kind. Recalled
claims are logged in `reads`. Subagents get no recall: their input is a parent's brief or message, not the user's.

### Saving

`memory.save(statement, kind, subject, scope, quote, files, said_by_user, user_asked)` in a cell, through the `memory`
tool (`src/memory/save.ts`):

- The session's turns are copied into `episodes` first, so the quote can be found. It is looked for in the session's
  episodes, newest first and the user's turns first when the user said it, skipping episodes that hold a
  `memory.save` call (the saving cell holds the quote in its own code). Found, it is the first version's evidence;
  not found, it is kept with no episode, marked missing. A later dream may drop unverified proposed claims; none does
  yet.
- `user_asked` makes the claim the user's (`origin` `user`, `confirmed`); otherwise it is the agent's (`agent`,
  `proposed`). `said_by_user` or `user_asked` make its `source` `user`.
- Without a subject, the claim goes under its kind's page ("Facts", "Decisions", "Preferences") until a dream groups it.
- Each file becomes an anchor at HEAD of the session's repository.

The system prompt and the tool's description tell the agent to save sparingly: the user's preferences, decisions with
their reasons, non-obvious facts it verified; never file contents or step-by-step progress. Storing everything loses
(see Problem).

### Dreaming

Started by hand (`/dream`, `makora dream`), or at a session's close when `memory.autoDream` is on and claims wait. It
runs as an asynchronous job modeled on Anthropic's Dreams API: starting it records a `pending` run and returns at once;
a detached worker moves it to `running`, then to `completed`, `failed` or `canceled`. `makora dream status` and
`makora dream cancel` act on the run. Two kinds share that lifecycle, its lock and its report.

- **One worker at a time**: an exclusive SQLite lock, like the session lock. A run left `running` with no lock
  held (the machine slept, the process died) is marked failed by the next start.

#### Consolidation (the default)

`src/memory/dream-consolidate.ts`. For each claim of the project (and each global claim) that is confirmed or proposed
and not consolidated, oldest first:

1. **Candidates**: the 4 most similar older claims (older by `created_at`, then id) that are confirmed or proposed, of
   the claim's project or global, with cosine similarity of the "<subject>: <statement>" embeddings of at least 0.45.
   Claims are embedded at dream start. Without embeddings, FTS5 ranks by words and the report says so.
2. **Labels**: the dreamer gets each pair, OLD the candidate and NEW the claim, rendered exactly as its training data
   (`pairMessage` in `src/memory/dreamer.ts`), and answers `{"relation", "reason"}`. A reply that does not parse counts
   as `distinct` and is listed in the report.
3. **Plan**: each pair's label applies (`decide`, `effectOf`). The merge is the strongest `same`, else `refines`; ties
   go to the most similar candidate. Every `updates` pair marks its older claim `possibly-outdated` with
   `superseded_by` the claim that stays live (the merge target, or the claim), and every `contradicts` pair opens a
   conflict between its older claim and that live claim, unless one is open between them. The merge target is not also
   updated or contradicted. Trust rule per pair: `refines` or `updates` from an observed claim onto a user one becomes
   `contradicts`. Grouping happens only when no label applied.
4. **Apply**, in one transaction per claim: `same`/`refines` set the new claim's `merged_into` and `merge_kind` (status
   `merged`), its evidence staying on its own row; `updates` makes the old claim `possibly-outdated` with
   `superseded_by` the new one; `contradicts` adds a `conflicts` row; when every candidate is `distinct` and the top
   similarity is at least 0.75, the new claim moves to the top candidate's subject. `consolidated_at` is set.
5. **Code anchors** (`src/memory/anchors.ts`): for each live claim of the project with anchors at a commit, `git log
   <commit>..HEAD -G<identifiers> -- :(top)<path>`, with at most 8 identifiers from the statement (backticked spans,
   quoted phrases of 8+ characters, `--flags`, camelCase, PascalCase and snake_case names; not file names). A match
   records `changed_by` and flags the claim in the report and the wiki; its status stays (a pilot measured 12% false
   alarms).

A claim's decision lands as it is made, unlike a sweep's staged set: a dream canceled halfway keeps the claims it
finished, each consistent, and the next consolidates the rest.

The dreamer (`memory.dreamModel`, a tagged union in code):

- `ollama/<name>`: Ollama's `/api/chat` over HTTP, with `"think": false` and temperature 0, as the model was trained.
  Default `ollama/hf.co/the-Xy/makora-dreamer-1.7b-GGUF:Q8_0`, makora's 1.7B model fine-tuned on labelled pairs: local,
  free, and trained on this prompt.
- `<provider>/<modelId>`: makora's model registry, as a sweep calls its models, with the cost counted against
  `memory.dreamBudgetUsd`.
- In `--fake` mode the fake model labels: `same` for equal statements, else `distinct`.

`makora dream setup` (`src/memory/dream-setup.ts`) checks Ollama answers at `memory.ollamaUrl` with version 0.40 or newer
(older ones cannot load the dreamer's architecture), pulls the dreamer and the embedding model when `/api/tags` lacks
them, and labels one pair to check the reply parses.

#### Sweep (`/dream sweep`, `makora dream --sweep`)

The first dream makora had, kept: it reads transcripts instead of saved claims (`src/memory/dream-sweep.ts`).

- **Input**: the sessions changed since the last sweep, plus the current claims.
- **Analyzers**: one call per slice of a session, on the cheap pstack tier. Each proposes notes (new claims,
  contradictions), every note with its evidence quotes.
- **Organizer**: one, on the judge tier. It is the only writer: it creates, confirms, revises, supersedes, disputes,
  links and retitles.
- **Staging**: changes go to the run's staged set, not into claims. Only a `completed` run applies them, in one
  transaction, and then renders the wiki. A failed or canceled run leaves its staged set for inspection and
  changes nothing.
- **Cost**: a ceiling per run, checked against an estimate before it starts; the run records what it spent.
  Anthropic's cookbook dream cost about $8 for 50 long sessions (about 12 MB) and $0.36 for 11 small ones.

### Use

`reads` logs each claim a search or a recall returns (the brief logs nothing, so it cannot keep itself in place).
`recentReads` counts them over the last 90 days: the brief orders by them within its tiers. `isUnused` marks an
observed `proposed` claim created more than 90 days ago with no read in that window; the brief and recall skip it, and
a consolidation's report lists the project's unused claims. It is computed, not stored: `claims.status` is a checked
column, and memory recreates the store on any schema change.

### Pointers

The python tool records the paths of a cell's successful `write` and `edit` calls (`CallLog.written`) and, after the
cell, asks `sessionPointers` (`src/memory/pointers.ts`) for the live claims of the project anchored to them: paths are
made relative to the repository's top, as `anchors.path` holds them. A claim is named once per conversation (a set in
the session's memory). The lines join the cell's result after Loki's notes; a memory that cannot be read gives one
note instead, never a failed cell.

### Escalation

`ollamaLabeler` asks Ollama for `logprobs` with the 8 likeliest tokens at each place. `relationOdds` finds the token
that starts the `relation` value of the reply (after `"relation": "`) and sums the probability of each likely token
into the one relation it begins: the five relations begin with five letters, so a prefix such as `up`, `ref` or `d`
names one. With `memory.escalate` on, `dreamWork` adds the judge tier's `registryLabeler`; a pair whose odds give
`updates` plus `contradicts` 0.02 or more (`shouldEscalate`) is labelled again by it, its label stands when it parses,
and `run.spend` counts it against the budget. The threshold comes from the dreamer's test split: through `makora dream bench` on
Ollama 0.40 it flags 105 of 352 pairs holding 15 of the 20 `updates` and `contradicts` pairs (agreement 86.1%,
macro-F1 0.64, 14 minutes for 352 pairs on a laptop). `src/memory/bench.ts` and `makora
dream bench` rerun that measurement on any labelled file.

### Wiki

`/wiki-setup <path> [folder]` points makora at an Obsidian vault and scaffolds it. `/wiki` (and `makora wiki`)
renders; a completed dream renders too.

Setup:

- The folder defaults to `makora`. It must be one folder name, not a path, and not `.obsidian`. Settings and the
  folder's marker both record it.
- It creates, from fixed templates:

  ```
  <path>/<folder>/
    .makora-wiki          marker: makora owns this folder; holds the layout version
    index.md              projects, and "Needs a look" (open conflicts, unconfirmed claims)
    sessions/
    bases/Subjects.base   subject pages: by project, needing a look, recently changed
    bases/Sessions.base   sessions by date, with the claims each produced
  ```

- It saves the path and folder in settings, then renders once.

| `<path>` is | Setup does |
| --- | --- |
| missing | creates it as a new vault (`.obsidian/`) and the folder |
| a vault without the folder | creates the folder only; nothing else in the vault is touched |
| already set up | nothing, except upgrading generated files when the layout version is newer |
| holding the folder without a marker | refuses: that folder holds someone's notes |
| a file, or not writable | refuses, with the reason |

Setup writes `.obsidian/` only into a vault it created. Rerunning it with another folder name creates the new
folder and leaves the old one, and says so.

Rendering:

- A pure function of the rows: the same rows give the same bytes. No model call.
- Writes only pages whose content hash changed since `wiki_pages` last recorded them, and deletes pages whose rows
  are gone. The folder is not swapped whole, because Obsidian would re-index all of it and drop open tabs.
- One page per subject: current claims first, each with its evidence quotes and links to the session pages they
  came from, then a History section of superseded versions with their dates. A claim shows the claims merged into
  it: `same` ones as "confirmed N times" with their quotes, `refines` ones as a "newest wording" line under the claim's own
  wording, which stays the headline (a refinement may drop part of the original), with the wordings in between in a
  folded callout. A `possibly-outdated` claim stays, marked, with a link to the newer claim; a claim whose anchor
  changed says "code changed since it was saved". A missing quote reads "not found in its session".
- One page per session: title, date, and the claims it produced. No transcript.
- Filenames come from stable keys, never from titles, so a link from the user's own notes survives a retitle. The
  readable title goes in frontmatter `aliases`.
- Links are `[[wikilinks]]`; Obsidian builds backlinks and the graph itself.
- Frontmatter has fixed properties (`id`, `project`, `kind`, `status`, `confidence`, `valid_from`, `updated`)
  that the Base files filter on. The layout version changes whenever they do.

## Answered while building

- **Reading a live session.** Durable's storage migrates its schema when it opens, so a read-only open fails. A dream
  copies a consistent snapshot of `session.sqlite` with SQLite's `VACUUM INTO` (safe on a live WAL database) and opens
  the copy, so a session open in another makora is read as it stands.
- **Bases in a new vault.** Obsidian 1.15 turns every core plugin whose key `.obsidian/core-plugins.json` lacks to its
  default, and Bases defaults to on. Setup makes an empty `.obsidian/` for a new vault and writes nothing else of
  Obsidian's; it warns when an existing vault sets `"bases": false`.
- **Project names in the vault.** A project's folder is its repository's name; when two repositories share one, the
  first by id keeps it and the others get a suffix from a hash of their id. The git remote is on the project's index.
- **Ollama.** `embeddinggemma-2` (768 dimensions); Ollama 0.40 cannot load `embeddinggemma` (wrong tensor count). Without Ollama, search ranks by words and says so, and a dream embeds
  later what it could not. Changing the model empties the vector tables: vectors of two models cannot be compared.
- **Shipping sqlite-vec.** Pinned at 0.1.9. `node:sqlite` loads it with `allowExtension`. A release is built on Linux,
  where npm installs only the Linux binary, so the build fetches the binary of every platform makora runs on from the
  URL `package-lock.json` pins and checks it against the lockfile's hash. `vec0` refuses a primary key bound as a float,
  which is how `node:sqlite` binds a JS number, so ids are bound as `BigInt`.
- **Atomic completion.** A dream's operations, marking its sessions read, and recording it completed are one
  transaction: a worker that dies between them would otherwise leave claims from a dream that says it failed, and
  sessions read twice.
- **The dream lock.** A completed dream releases it before embedding and rendering, which only make memory searchable
  and readable, so the next dream does not wait for them.

## Not built yet

- **The user's notes vault as a source.** The trust order puts the user's own notes first, but dreams do not read a
  notes vault yet.
- **Unverified claims.** A proposed claim whose quote was never found stays; a dream could drop it.
- **Pruning.** An unused claim falls out of the brief and recall (`src/memory/use.ts`); nothing deletes it yet.
- **Sweep prompts.** `memory-1` is a first version: general guidance and the model's judgment, as the article found
  works better than rules such as "record only failures". It needs tuning on real sessions, and every claim version
  records the prompt version that wrote it.
