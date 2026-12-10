# Style for `docs/`: strict and technical

These rules come from how the Loki and Ultron documentation is written. They apply to everything under a project's
`docs/`, its README sections and its result files. No simplification here: the reader maintains the code.

## Rules for every document

- **Say what it does, then what it guarantees.** The first two sentences are the behaviour and the promise, with the
  number when there is one: "reviewed within two minutes of being picked up; every finding is checked against the
  real source by a second model call before it is posted".
- **Exact values.** Versions, limits, defaults, units, file paths, setting names and environment variables, each in
  backticks, each as the code has it. "80 steps as written and 120 after expansion", not "a generous limit".
- **Say what happens when a rule cannot apply.** "Unknown matched writes and malformed payloads are denied."
  "Without Oxlint, the parser-free equivalents run and the missing analyzer is reported as `NOT CHECKED`."
- **Say what a feature does not prove.** "This local log is not tamper-proof and cannot establish that unobserved
  events were checked."
- **A restriction carries its reason.** "Global settings only, so a repository cannot switch its own checks off."
- **A claim points at its source**: the file (and line when it helps), the commit, or the result file, as a relative
  link or a path in backticks. Never a `file://` path or one under a home directory.
- **Status in the heading** when a part is not finished: "(experimental)".
- **Tables for choices, settings and comparisons.** A settings table has Setting, Default and Description, and the
  description names the environment variable that overrides it.
- **No sales words.** No "powerful", "seamless", "blazing". The number is the adjective.

## Reference doc (how a feature behaves)

Headings are the reader's questions, in the order they arise:

1. One paragraph: what it is and the guarantee.
2. Quick start: the commands, in a code block, with a comment on each line that needs one.
3. What triggers it / what runs, and when.
4. What it writes, posts or returns.
5. Settings (the table).
6. Limits and what it does not do.
7. How to stop it or turn it off.
8. Files it reads and writes.
9. Privacy and safety, when it touches user data, credentials or the network.

For a set of similar things (rules, checks, commands), give each the same fields in the same order. For a check:
**What it catches**, **Why it matters**, **How it guides the fix**. Name its ID and source file in the heading.

## Research note (a measurement, an audit, a plan)

File: `docs/research/<topic>-<YYYY-MM>.md`. The title carries the scope: a version range, a date or the sample size
("200-PR audit", "`v1.0` to `v2.0`").

1. **Top-line summary**, first, in two to four sentences: the finding with its counts, then the recommendation.
2. **What ran**: the corpus or sample, how it was chosen, versions, seeds, the exact command. Enough to run it again.
3. **Findings**, each count with its denominator and percent: "missing or weak tests (70/200 PRs, 35%)".
4. **Evidence table**: Defect or finding, Primary evidence (`path:line`), Impact, What would catch it.
5. **Why the last attempt failed**, when this replaces an earlier approach, before the new plan.
6. **Proposals, each with its cost** in the heading or first line: latency, size, money, or time to build.
7. **Gates**: numbered conditions with thresholds an idea must pass before it ships
   ("`effective_rank / dim >= 0.6`"), when the note proposes something unproven.
8. **Ranked build order**, as a table: Rank, Initiative, Cost, What it unlocks.
9. **Honest limits and unresolved gaps**: what was not measured, what the method cannot show.

## Results (a benchmark, an evaluation)

- Conditions sit next to the table: benchmark and version, model, reasoning level, seeds, sample size, the date.
- The baseline is a row in the same table, above the project's own row.
- Lead with the caveat when there is one: "This is a synthetic, author-written benchmark, not an independent
  product ranking."
- Define each column, including what does not count: "Control feedback is not a false-positive count."
- One sentence says how to read the numbers: "Accuracy is a tie: a one-task gap at n=50 is noise."
- Link the raw result file. Results measured on an older version say so in the heading.

## Invalidated runs

A run that must not be used stays where it is, with an `INVALIDATED.md` beside it:

1. First line: "Do not use this directory as ..." and what it must not be used for.
2. What was wrong, exactly (the setting, the value, why it was invalid).
3. What the bad result reflects instead.
4. That the records are unchanged.
5. What the corrected run does differently, and the test that now guards it.

## A fix

Name the commit, the symptom, the cause in one sentence, and the regression test:
"Verified false positives fixed (`b912ac6`)", then one numbered line per case with the input that triggered it.

## README sections

- One bold sentence saying what the project is, then a paragraph that walks through what it does, in order.
- Start the rationale from the failure it prevents, in concrete terms.
- Principles are numbered: a bold claim, then its reason in one sentence.
- Code or a table before prose: show the call, then explain it.
- A demo's caption says what is real and what is simulated.
- Credits name each source and what was taken from it.
