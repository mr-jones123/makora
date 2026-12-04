# STITCH++ harnesses

[STITCH++](https://stitch.c.mov) (`stitch-fuzz`) fuzzes code through its API: it chains small stubs into programs,
mutates the calls and their arguments under coverage guidance, and reports a failed `check(...)` as a crash with a
reproducer. Everything builds and runs in Docker. Each folder here is one project; the practice is Ultron's (MIT).

| Project | Code | Checks |
| --- | --- | --- |
| `secret-masker` | `src/repl/secrets.ts` | Streaming a text in any chunks masks it as masking it whole does; a flagged example of the rules on its own line never survives; `maskJson` masks each string as `mask` does |

Run one, with a headless Docker VM (colima) rather than Docker Desktop:

```sh
colima start --profile stitch               # once per boot; `colima stop --profile stitch` when done
cd apps/makora/stitch/secret-masker
node prepare.mjs                            # the bundle, keys, seeds and dictionary; again after changing the code
export DOCKER_CONTEXT=colima-stitch BUILDX_BUILDER=colima-stitch
uvx --from stitch-fuzz==0.2.0 stitch build && uvx --from stitch-fuzz==0.2.0 stitch check
uvx --from stitch-fuzz==0.2.0 stitch probe --secs 30
uvx --from stitch-fuzz==0.2.0 stitch crashes probe    # triage; `stitch write <id>` gives a standalone reproducer
```

`colima start` makes its context the default one; `docker context use desktop-linux` switches back. `prepare.mjs`
writes `lib/` and `harness/data/` and both stay out of git: joined, the rules' examples are whole fake keys, which
secret scanners refuse. A crash becomes a failing test in `test/repl-guards.test.ts` before its fix (`AGENTS.md`).
