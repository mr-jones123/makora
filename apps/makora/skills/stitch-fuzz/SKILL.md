---
name: stitch-fuzz
description: "Fuzz code through its real API with STITCH++ (stitch-fuzz): small typed stubs chained into stateful programs, mutated under coverage guidance, with check(...) invariants and minimized reproducers. Use for code that parses or transforms input (parsers, maskers, renderers, codecs) or a stateful API, to find crashes and broken invariants, or when a playbook's verify step asks for a STITCH++ run."
---

# STITCH++ fuzzing

STITCH++ (`stitch-fuzz`) tests a library through its own API. You write stubs: small functions that each make one
call, with typed arguments. STITCH++ chains them into programs (create an object, use it, pass it on), changes the
calls and their arguments toward code that has not run yet, and reports a crash, an exception the library does not
declare, a timeout, or a `check(cond, "why")` that is false. It shrinks each failure to a short program and can write
a standalone reproducer. It builds and runs in Docker.

It finds what example tests miss: an input split in two places, a call order nobody wrote down, a value at a size
limit. A property test with random inputs is a weaker stand-in when Docker is not available; say which one you ran.

## Setup

- Run it without installing: `uvx --from stitch-fuzz==<version> stitch ...`. A project pins its version in
  `stitch.toml` (`stitch_version`); use exactly that version, and never edit the pin to silence a mismatch.
- It needs Docker with buildx. Without Docker Desktop, a headless VM works: `colima start --profile stitch`, then
  run each command with `DOCKER_CONTEXT=colima-stitch BUILDX_BUILDER=colima-stitch`. `colima start` makes its context
  the default; `docker context use desktop-linux` switches back.
- Read the guide for the target's language before writing stubs: `stitch guide <language>` and `stitch guide stubs`.

## Where the harness lives

- A repository's harnesses live in `stitch/<target>/` (in makora's repository, `apps/makora/stitch/<target>/`, with a
  README that says how to run them). Use the one that covers the code you changed.
- Without one, write a small throwaway harness outside the repository, in `~/.makora/stitch/<repo>-<id>/`, aimed at
  the functions the change touched. Never commit a throwaway harness.
- Generated inputs that hold whole fake secrets (keys, tokens) stay out of git; generate them before a build.

## Steps

1. `stitch init <dir> --lang <language> --path <checkout>`; edit the `Dockerfile` until `stitch build --image-only`
   works.
2. Write the stubs. Read the code's own tests first: they show the real contract. Write producers, then the calls
   that use and change objects, then `check(...)` stubs for properties that always hold: a round trip, idempotence,
   two APIs that must agree, streamed input that must give what the whole input gives.
3. `stitch build && stitch check` until it reports no issues.
4. `stitch probe --secs 30`. Fix any stub it says never succeeds or is often skipped; keep the bail rate under half.
   Start a long run as a job (`bash(..., yield_after=0)`) and do other work until it ends.
5. `stitch crashes probe`. For each crash, `stitch exec <id> --trace`, then decide: a harness bug (a wrong check, a
   guard the library does not need) or a real bug. Fix harness bugs in the harness.
6. A real bug becomes a failing test in the repository first (`stitch minimize <id>` and `stitch write <id>` give a
   short reproducer to copy from), then the fix. Run the probe again until it finds nothing.

## Rules

- One producer per kind of object; constrain arguments (`Range`, `OneOf`) rather than rejecting values in the stub.
- Pick existing keys and indexes with a `Src` argument, in a stable order.
- Add no guard the library does not need: every guard hides behavior from the fuzzer.
- Keep a program's state in objects and their attributes, never in module variables: one worker runs many programs.
- Report a library bug only once `stitch exec <id>` reproduces it.

## Report

The target and its stubs, the probe's numbers (executions, edges, bail rate, crashes), each crash with its cause and
what fixed it (test and commit), and the command that runs the probe again.
