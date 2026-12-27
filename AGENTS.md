# Working in bit

- The operator is experienced with single-tenant software but new to building agent
  harnesses. In plans, reviews, and explanations, focus on the harness-specific
  mechanics and tradeoffs: session and attempt identity, tool/MCP authority,
  credential isolation, policy hooks, stream durability, interruption, recovery,
  and uncertain outcomes. Keep ordinary single-tenant application plumbing brief
  unless it is needed to explain a harness boundary.
- The app is intended for tablet-sized screens and larger, not mobile phones.
  Verify responsive UI from tablet widths upward; do not spend roadmap or
  implementation effort fixing phone-width layout solely for mobile support.
- Use Bun 1.5.0 and the committed `bun.lock`. Install with
  `bun install --frozen-lockfile`; do not add another package manager's lockfile.
- Commands from this root: `bun run dev`, `bun run build`, `bun run typecheck`,
  `bun run test`, `bun run test:persistence`, `bun run lint`, `bun run format:check`,
  `bun run format`. `test:persistence` is the real-SQLite subset; `test` includes it.
- Data folders: bit keeps control data (`control.sqlite`, skills, harness records, backups)
  in `BIT_CONFIG_DIR` and one folder per target under `HUNT_ROOT` (default
  `<BIT_CONFIG_DIR>/targets`). Run from source, the server refuses to start without
  `BIT_CONFIG_DIR`; only a released build falls back to `~/.bit`. `bun run dev` sets it to
  the dev data, `apps/server/.runtime/hunt` (targets in its `targets/`), port 3000. A
  recipe that sets `HUNT_ROOT` sets `BIT_CONFIG_DIR` too (`bun run dev` alone reads a lone
  `HUNT_ROOT` as both). **Never let a test, recipe or live check reach `~/.bit`** or the
  real Bun global prefix: use `--config-dir <throwaway>` and `BUN_INSTALL=<throwaway>`.
- Release routine (`docs/release.md`): from a clean, merged develop,
  `bun run release <version>` builds and smoke-tests `releases/bit-<version>.tgz`, then cuts
  `release/<version>` from develop (version in `package.json`, a `CHANGELOG.md` section),
  tags it `bit-v<version>`, fast-forwards develop to it and pushes that branch to origin;
  first install `bun add -g "$PWD/releases/bit-<version>.tgz" && bit start` (an absolute
  path: Bun refuses a relative one in `add -g`), later
  `bit upgrade releases/bit-<version>.tgz`. The tag and develop stay local: the release
  branch is the one thing a release pushes.
- Keep TypeScript strict and ESM. Verify Effect v4 APIs against installed types;
  v3 examples are not reliable. Use Effect Schema, not a direct Zod dependency.
- The Effect devtools are advisory and sit beside the gates, not inside them.
  `bun run lint` stays ESLint: it owns the browser-safety import boundary and
  unused-vars, and the Effect Oxlint preset carries neither. `bun run lint:oxlint`
  is the Effect-rule pass, and it currently reports pre-existing findings, so do not
  treat a non-zero exit as a regression without diffing against the baseline. It is the
  one command that runs under a 4.5 GB cap, not 2 GB:
  `systemd-run --user --scope -q -p MemoryMax=4608M -p MemorySwapMax=0 timeout 900 bun run lint:oxlint`.
  Its type-aware side (tsgolint) peaks anywhere between about 2.1 and 2.9 GB from one run
  to the next on the same tree (2061–2925 MiB over 14 runs on two commits, read from the
  cgroup's own `memory.peak`, not from `ps`, which samples and misses the peak), so under
  2560 M one run in six was OOM-killed. A killed run does not look like one: it prints no
  finding and reports SIGTERM (exit 143). The script keeps `--threads=2`; an earlier
  measurement with 2 and 1 showed no difference in the peak. The peak is climbing as the
  tree grows: 2.80 GB at 717a96ee, then 3.07 and 3.42 GB (3,415,638,016 B) on two runs at
  the round lan head, and 2.94–3.78 GB over five runs at a 5 G cap in Follow-ups T, where
  a run was killed at 3584 M. The operator raised the cap to 4608 M on 2026-12-20. Do not
  raise it again on a single run's word; a run killed at it is the signal to measure a
  larger cap (and `--threads=1` again) over several runs before changing this line.
  `bun run typecheck` stays stock `tsc` at the pinned TypeScript; the Effect
  diagnostics come from `effect-tsgo tsc -p <project>`, which brings its own
  TypeScript 7 and never changes what CI compiles with.
- TypeScript stays pinned at 6.0.3. `typescript-eslint` requires `<6.1.0` and
  `svelte-check` requires `^5 || ^6`, so a TypeScript 7 upgrade breaks `lint` and
  `typecheck`. `@effect/tsgo` does not need it: its compiler is bundled. The root
  `prepare` script is therefore `effect-tsgo patch --no-typescript --oxlint`, which
  patches only the Oxlint binaries. Do not alias `@typescript/native` to a
  TypeScript 7 release to satisfy the patcher — that package's `tsc` bin hijacks
  `node_modules/.bin/tsc` and silently moves `typecheck` and `build` onto TS 7.
- Contracts must remain browser-safe: no server, Bun, Node, or persistence imports.
  Web code consumes contracts, never server implementation.
- Persistence is `effect/sql` with the `@effect/sql-sqlite-bun` driver. No ORM.
  Write parameterised tagged-template SQL and decode rows with `SqlSchema`; never
  interpolate a value into statement text. Transaction bodies are ordinary Effects
  and may yield, but must not do harness, HTTP or filesystem work — SQLite's single
  write lock is held for their duration.
- Migrations are `effect/sql/Migrator` entries in `MIGRATIONS`, statically imported
  and ordered. Append; never edit an applied one. There is no `down` or `redo`:
  retract a migration with a new forward one. A failed migration rolls back, and
  surfaces as a defect unless run through `runMigrations`.
- Migration ids are not contract versions. The observation contract is at version 1
  (`OBSERVATION_CONTRACT_VERSION`) and nothing has been published, so name shapes for
  what they hold, not for a release history that does not exist: an observation is
  `caseBased` or `summary`, which is its _record format_. Do not reintroduce
  version-numbered or "older/superseded" naming for a shape that is still v1.
- Add server folders only when implementing a real feature. This is foundation
  work, not an implementation of the architecture in `DECISIONS.md`.
- Keep credentials, runtime databases, and evidence out of git. Do not copy code
  from AGPL reference repositories.
- For persistence changes, run `bun run test:persistence` as well as typecheck:
  nothing checks SQL identifiers or placeholders at compile time, so every
  repository statement and every migration path has to be executed against a real
  file. Run build, lint, and format checks before handing off changes.
- Run the full `bun run test` under a 1.5 GB memory limit
  (`-p MemoryMax=1536M`), and every other test command under 1 GB, as
  `systemd-run --user --scope -q -p MemoryMax=1G -p MemorySwapMax=0 timeout 900 <command>`.
  The full suite has the larger limit because the server's `test` script runs its files on
  three workers (`bun test --parallel=3`; operator, 2026-12-23). Measured once each on the
  server package at f3ff0316: one process 890 s, `memory.peak` 993 MB; two workers 491 s,
  893 MB; three workers 342 s, 1116 MB; the same single known failure (the ext4 uploads
  test) each time. The whole `bun run test` then took 344 s under the 1.5 GB limit,
  `memory.peak` 1364 MB. The figures below are from before that, with one process. The operator's machine has little memory to spare, and a test
  that runs away takes the machine and every agent on it down; under the limit only that
  test process dies. `bun run test` runs one package at a time (`--concurrency=1` in the
  root script), and the whole of it fits: under one 1 GB scope, with `TMPDIR` off `/tmp`
  and `timeout 2400`, the scope's `memory.peak` was 960 MB (945 s) against 980 MB
  (1149 s) when turbo ran the packages side by side (round lan, 2026-12-19). That
  `memory.peak` counts page cache as well as the processes, which is why it sits near
  the limit without anything being killed; the kernel reclaims the cache first. Split by
  the scope's `memory.stat` at the peak, it was 641.5 MB `anon` and 362.4 MB `file`, and the
  same suite passed under an 800 MB cap through page-cache reclaim with no OOM kill. The
  real limit is therefore `anon` plus kernel memory, about 670 MB, not the 1 GB on the
  scope — and that holds only while `TMPDIR` stays off tmpfs: files on tmpfs are `shmem`,
  which counts like `anon` and cannot be reclaimed. Read `anon` and `file` from
  `memory.stat`, not only `memory.peak`, when you report a suite's memory. Running
  one package at a time also ended the two failures that came only from load (an ST3c
  briefing test past its 5 s timeout, the Pi SIGKILL containment test). A run killed at
  its limit is a bug to investigate, not a reason to raise the limit. Give the full suite
  `timeout 2400`, not 900: on a loaded machine it can still pass 15 minutes. Typecheck, build and install are not tests and do not fit in 1 GB
  (measured: the server's `tsc` alone peaks at 1.12 GB, `vite build` at 1.1 GB), so run
  them one package at a time under a 2 GB limit instead:
  `systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 timeout 900 bun run typecheck --concurrency=1`,
  and the same for `bun run build --concurrency=1` and `bun install --frozen-lockfile`.
  Setting `NODE_OPTIONS` in the environment does not help, though **not** because turbo
  drops it: measured on turbo 2.11.9, it reaches the task even in strict env mode (only
  `TMPDIR` is dropped there). Whatever makes an outer `NODE_OPTIONS` ineffective, it is not
  that, and it has not been diagnosed. The server's own
  `typecheck` script therefore sets `NODE_OPTIONS=--max-old-space-size=1650` inside the
  script: Node sizes its heap from the cgroup limit (~1.2 GB under 2 GB), and the server's
  `tsc` no longer fits in that. (It was 1536 until round savepause1, whose first two tools
  took `tsc` past it; at 1650 the scope's `memory.peak` is 1.95 GB of the 2 GB.) The known cause of a
  runaway test is a failing assertion on happy-dom nodes: never `toEqual` a node or an
  array of nodes — compare strings (`outerHTML`, `textContent`).
  When a test mutates a file to prove it can fail, copy the file first and restore from
  the copy; a killed run never reaches a cleanup step after it.
- Run the suites with their temp folders off `/tmp`:
  `TMPDIR=/run/media/hbt/work/<throwaway> … bun run test --env-mode=loose`. The suites leave
  their `bit-*` folders behind, and the real ceiling on `/tmp` is not its 16 GB size but a
  **user quota of 12.24 GiB**, hard and soft. `df` cannot see that quota — it reported
  3.06 GiB available while the quota was at 0 — so `df -h /tmp` is no check at all. Add up
  what is there instead (`du -sh /tmp/* | sort -rh`) against the 12.24 GiB ceiling, and know
  that most of it is usually not bit's (`node-compile-cache` ~3.7 GiB, `claude-1000`
  ~2.5 GiB).
  Once the quota is spent, Claude Code loses the captured output of _every_ command and
  SQLite opens start failing, which reads as thousands of regressions that are not real.
  The word in the log is mostly **"disk I/O error"**, not `EDQUOT` — in one spent-quota run,
  912 lines of the former against 5 of the latter. Never read a mass failure as a regression
  without checking the quota first.
  `--env-mode=loose` is required because turbo's strict mode drops `TMPDIR`.
  To actually reclaim space, two steps: `bit-trash` moves a `/tmp` path to
  `/tmp/.bit-trash-<uid>` on the same tmpfs and so frees nothing by itself, then
  `BIT_TRASH_KEEP_MINUTES=10 bit-trash-empty` deletes what is older than ten minutes (the
  hourly timer would otherwise wait six hours). Moving a `/tmp` path to the work volume and
  trashing it there is fine too — it is the `rm -rf` that is forbidden, not the relocation.
  Caveat while the ext4 upload-undo bug is open: with `TMPDIR` on the work volume one
  uploads test fails (it passes only on tmpfs), and turbo then skips the packages it had not
  started, so that run reports less than it looks.
- Clean up throwaway paths (test data dirs, browser profiles, logs, scratch scripts, a
  test session's `~/.claude/projects/*` or `~/.pi/agent/sessions/*` folder) with `bit-trash <path>...`, never
  `rm -rf`/`rm -r`/`rm -f`: on the operator's machine a recursive delete stops an agent for
  approval even in full-access mode. `bit-trash` (`~/.local/bin`) moves each path into a
  trash folder that an hourly user timer empties after six hours, and accepts only paths
  under `/run/media/hbt/work`, `/tmp`, `~/.claude/projects` and `~/.pi/agent/sessions`
  (never the operator's own `--home-hbt--` there), never this repo. Do not
  reword a delete to get past the check. Stopping your own processes by recorded PID, port
  or scope unit needs no approval; never kill by name or with `pkill -f`/`pgrep -f`.
- Keep evidence — logs, screenshots, CDP dumps and the scripts that made them for a live check
  or review — in one dedicated folder per piece of work under
  `/run/media/hbt/work/bit_evidence/<name>/` (e.g. `bit_evidence/followups-c-review/`), never
  directly in `/run/media/hbt/work/` and never in this repo. Strip login tokens and keys from
  what you keep. Throwaway runtime state (data folders, browser profiles) is not evidence:
  `bit-trash` it when done.
- When in doubt about how to implement a functionality or how EffectV4 works, look
  the EffectV4, OpenCode/ T3Code better-agent repositories and gain inspiration
  from that about how how such a functionality should be implemented.
- Delegate short-lived work — research, a codebase survey, a focused question —
  to the **OpenCode** harness on GLM 5.3: `glm-5.3` from the z.ai coding plan, or
  `glm-5.3-flash` from the OpenCode plan. Either is enough for a task that reads
  and reports, and neither spends the frontier-model budget that long-running
  implementation and review work needs. Implementation, code review and anything
  holding a design decision stay on the stronger model.
  Resolve the id from the harness's live catalogue rather than hardcoding one —
  `@opencode/schema`'s `Agent.Info.model` is a `Model.Ref`, and the OpenCode plan
  currently spells its entry `opencode/glm-5.3-flash-free`
  (`apps/server/src/spike/usageProbe.ts:75`). The z.ai entry depends on the
  provider the operator has configured and is not pinned here for the same reason.
