# Stable local release and error reporting — design

Date: 2026-12-18. Status: **approved by the operator, 2026-12-18.**

## Why

The operator wants a **stable bit to use for real work while development continues on `develop`**. Today the only
way to run bit is from the repository (`bun run dev`, Vite in front of the server), so the bit in use changes whenever
develop does, shares the repository's `.runtime/` data, and stops when the dev session does.

The release gives a versioned, installed `bit` command — in the spirit of `opencode web` — that runs the server in the
background from its own data folder. Error reporting sends every error the release meets to the operator's Rustrak, so
problems found in real use come back to development.

## Goals

1. `bun run release <version>` in the repository produces one installable file, `releases/bit-<version>.tgz`.
2. `bun add -g releases/bit-<version>.tgz` installs a `bit` command. Bun is already on the machine; nothing is
   compiled into a binary and nothing is published to the npm registry.
3. `bit start` runs the server in the background; one port serves both the API and the web app.
4. The release keeps its data in **`BIT_CONFIG_DIR`, default `~/.bit`**, and listens on **`PORT`, default 9292**.
   `HUNT_ROOT` is only where the target folders live.
5. A first install starts **empty**.
6. The release runs its own migrations on start, and **backs up every database first** whenever a migration is due.
   A backup can be restored.
7. With `BIT_ERROR_DSN` set, every error the server or the web app meets goes to Rustrak, with everything that
   pertains to it, tagged with the release version. bit's scheduled work reports as Rustrak cron monitors.

## Non-goals

- Importing the current dev data (`.runtime/hunt`) into the release. The operator chose to start empty.
- Phones, autostart at login or boot, Windows or macOS. (`bit start` after a reboot is the expected routine; a
  permanent unit file can come later if wanted.)
- Publishing to npm, signing, auto-update.
- Changing how harness instances are configured (`HARNESS_INSTANCES` works as today; it is set in the release's
  config file like any other variable).
- Tracing/performance, session replay, profiling.

## Anti-goals (would make it a failure even if it works)

- **A dev or delegate run touching the release's data.** A server started from source must never default into
  `~/.bit`.
- **The release changing because of what a shell happens to export** (a stray `PORT` or `HUNT_ROOT` for another tool).
- **An upgrade that migrates real data with no way back.**
- **Agents able to read the Rustrak address** through their environment.
- **Test and delegate runs flooding Rustrak.**

## Decided by the operator (2026-12-18)

- Local release, installed from a file; Bun assumed present.
- `BIT_CONFIG_DIR`, default `~/.bit`, for bit's own data; `HUNT_ROOT` for target folders only.
- `PORT` default 9292.
- First install starts empty.
- Migrations run on start, with a built-in backup mechanism.
- Commands `start`, `stop`, `status`, `logs`, `open`, `restore` (the orchestrator's proposal, accepted).
- Background service through `systemd-run --user` (accepted).
- Rustrak at `https://…@errors.poppynz.com/7` (the full DSN is in the operator's message of 2026-12-18 and goes only
  in the release's config file, never in git). Reachable only over the operator's VPN.
- **Send everything that pertains to the error.** Engagement data is throwaway test data; no scrubbing.
- Configure Rustrak's cron monitors as well.
- The first-boot password is overridable by an environment variable (`BIT_PASSWORD`, §3).
- Design approved 2026-12-18.

## Approaches considered

**Packaging.**

- _Chosen:_ a package tarball built by a release script and installed with `bun add -g`. Bun is present; this keeps
  the shipped code readable and the install one command.
- _Rejected:_ `bun build --compile` single binary (the operator said Bun is present; a binary would also have to carry
  the Claude Agent SDK's bundled CLI). _Rejected:_ npm registry (local only).

**Running in the background.**

- _Chosen:_ a transient user service, `systemd-run --user --unit=<name> …`. bit already relies on the user manager for
  Pi's scopes; the service gets restart-on-failure and journal logs, and nothing is installed outside bit.
- _Rejected:_ a detached child with a pid file (no restart, own log rotation, stale pid files). _Rejected:_ a permanent
  unit file in `~/.config/systemd/user` (autostart was not asked for; can be added later as `bit enable`).

**Error reporting.**

- _Chosen:_ the official Sentry SDKs (Rustrak speaks the Sentry protocol): `@sentry/bun` on the server, `@sentry/svelte`
  in the web app, the browser's events tunnelled through bit's own server.
- _Rejected:_ hand-written envelope posting (more code for the same result). _Rejected:_ OpenTelemetry (Rustrak does
  not take it).

## Design

### 1. Folders and variables

**`BIT_CONFIG_DIR`** (new catalogue entry, a path) holds what belongs to the installation:

```
~/.bit/
  bit.env            the release's settings (the CLI reads it; see §3)
  control.sqlite     the control database (was <HUNT_ROOT>/control.sqlite)
  skills/            target skills (was <HUNT_ROOT>/target-skills or its current name)
  processes/         owned-process records (was derived from HUNT_ROOT)
  backups/           §4
  version            the version that last ran here (§4)
  targets/           the default HUNT_ROOT
```

**`HUNT_ROOT`** keeps one meaning: the folder holding **one folder per target** (`<HUNT_ROOT>/<targetId>/hunt.sqlite`,
evidence, planning, goal and import folders — today's `targets/<id>/` contents, unchanged). Default
`<BIT_CONFIG_DIR>/targets`. So `BIT_CONFIG_DIR=X HUNT_ROOT=X/targets` is byte-for-byte today's layout at `X`, which is
how dev keeps its existing `.runtime/hunt` data with no move.

The server's scope id (`serverScopeId`, which keeps two bit servers' Pi scopes apart) derives from `BIT_CONFIG_DIR`
instead of `HUNT_ROOT`.

**Defaults and the source-run guard.**

- `BIT_CONFIG_DIR` default `~/.bit`; `PORT` default 9292 (was 3000).
- **A server started from source refuses to start when `BIT_CONFIG_DIR` is unset**, with a sentence naming it. Only
  the released build may fall back to `~/.bit`. This is what stops a delegate's or a test's server from writing into
  the operator's real data (anti-goal 1). The released build knows it is one because the release script stamps a
  version into it (§5); a source run has none.
- `bun run dev` sets `BIT_CONFIG_DIR=<repo>/.runtime/hunt`, `HUNT_ROOT=<repo>/.runtime/hunt/targets` and `PORT=3000`
  unless already set, so the dev routine and its data are unchanged.
- Delegate briefs and the AGENTS.md recipes that set `HUNT_ROOT=<throwaway>` must set `BIT_CONFIG_DIR` too; AGENTS.md
  is updated.

`WORKSPACE_ROOT` (the folder picker's root, default `$HOME`) is unchanged.

### 2. The server serves the web app

In a release, the control plane's listener also serves the built web app (`apps/web/build`, adapter-static output:
`index.html` and `_app/`), same origin as the API — which `vite.config.ts` already anticipates ("from the server itself
in a packaged deployment"). Any path not under the API and not a file answers `index.html` (client-side routes).
Static files under `_app/immutable/` are cacheable; `index.html` is not. When no web build is present (a source run),
nothing changes: Vite serves the app in dev as today.

The health route reports the version (`{ status, version }`) so `bit status` can show it.

### 3. The `bit` command

A small CLI (new workspace `apps/cli`, TypeScript, run by Bun) shipped in the package as its `bin`.

| command                  | what it does                                                                                                                                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bit start`              | Creates `BIT_CONFIG_DIR` if missing (mode 0700). Builds the service environment (below). Starts the server as a transient user service, `Restart=on-failure`. Waits for the health route, then prints the URL — and, on first boot, the generated browser password (below). Already running: says so. |
| `bit stop`               | Says how many goals and agents are running, and asks to confirm when any are (`--yes` skips). Stops the service; bit's own shutdown winds them down, and continuation picks them up after the next start, as after any restart today.                                                                 |
| `bit status`             | Running or not, version, URL, `BIT_CONFIG_DIR`, `HUNT_ROOT`, uptime, last backup.                                                                                                                                                                                                                     |
| `bit logs [-f]`          | `journalctl --user -u <unit>`.                                                                                                                                                                                                                                                                        |
| `bit open`               | Opens the URL with `xdg-open` (prints it when that fails).                                                                                                                                                                                                                                            |
| `bit serve`              | Runs the server in the foreground (what the service runs; also for debugging).                                                                                                                                                                                                                        |
| `bit backup`             | Takes a backup now (§4). Works with the server running.                                                                                                                                                                                                                                               |
| `bit restore <backup>`   | Server must be stopped. Puts the backup's databases back (§4).                                                                                                                                                                                                                                        |
| `bit upgrade <file.tgz>` | `stop` (same confirmation), `bun add -g <file>`, `start`.                                                                                                                                                                                                                                             |
| `bit --version`          | The installed version.                                                                                                                                                                                                                                                                                |

**Which installation:** the CLI takes `BIT_CONFIG_DIR` from the shell — the **one** catalogue variable it does, since
it names which installation a command is about (and `bit.env` lives inside it) — defaulting to `~/.bit`. Every command
also accepts `--config-dir <path>`, which wins. The operator named `BIT_CONFIG_DIR` as the switch; a stray export of
that particular name is not expected.

**Stopping cleanly:** the service runs with `KillMode=mixed` and a stop timeout longer than `GOAL_WIND_DOWN_MS`, so
systemd sends SIGTERM to bit's main process only and bit's own shutdown ends its Claude Code children (systemd's
default would signal the whole cgroup at once). Pi children live in their own scopes, as today.

**The first-boot password.** Overridable by environment variable (operator, 2026-12-18): `BIT_PASSWORD`, the existing
catalogue entry, set either in `bit.env` or in the shell that runs `bit start` (`BIT_PASSWORD=… bit start`).

- **Its rule changes from "wins on every boot, never stored" to "when set, it becomes the stored password".** Set:
  its argon2id hash replaces whatever `control.sqlite` holds, so setting it once on the first start is enough and
  later starts without it keep that password. Unset: the stored password stays. Nothing stored and unset: one is
  generated, as today. Still read once and deleted from the server's environment, as today.
- So the first start can be `BIT_PASSWORD=… bit start`, and a forgotten password is reset the same way.
- **It is the second catalogue variable the CLI takes from the shell** (after `BIT_CONFIG_DIR`), and only for
  `start`/`upgrade`: it is passed to the service by name like the rest. The shell's value wins over `bit.env`'s.
  A stray export is harmless here: it sets the password to what the operator already typed.
- Generated (nothing set, nothing stored): when started by the CLI, bit writes it to `~/.bit/first-password`
  (mode 0600) instead of only printing it, so it does not sit in the journal; `bit start` prints it once and deletes
  the file.

**Unit name:** `bit-<short hash of BIT_CONFIG_DIR>`, so a second installation (another config dir) never collides,
matching how `serverScopeId` already namespaces scopes.

**The service environment.** A user service does not inherit the shell, so the CLI composes it:

- **bit's own variables** (every name in `@bit/env`'s catalogue) come **only from `~/.bit/bit.env` and the
  defaults**, never from the shell (the two exceptions are `BIT_CONFIG_DIR` and `BIT_PASSWORD`, above) — the release must not move because a shell exports `PORT` (anti-goal 2).
  `bit.env` is `KEY=VALUE` lines; the CLI writes a commented template on first start listing every variable from the
  catalogue (the same text as `.env.example`).
- **Everything else comes from the shell `bit start` runs in** (`PATH`, `HOME`, harness logins and settings), minus
  Claude Code's own session variables (`CLAUDECODE`, `CLAUDE_CODE_*` set by a parent session — the scrub the live
  recipes already use). This keeps "the CLI runs as if I launched it" for the harnesses.
- Passed to `systemd-run` by name (`--setenv=NAME`, which takes the value from `systemd-run`'s own environment), so no
  value appears on a command line and the shell's logins are not written to a file. If that proves unworkable, a
  0600 environment file rewritten on each start is the fallback.
- **What "agents cannot see it" means here:** the requirement is the agents' _environment_ — `BIT_ERROR_DSN` and
  `BIT_PASSWORD` are deleted from the server's environment once read and are on the scrub list. Agents run as the
  operator's user with no file sandbox, so files under `~/.bit` (mode 0600) are not hidden from them, exactly as the
  harness config folders are not today (accepted earlier as operator settings).

### 4. Migrations and backups

On start, **before any database is migrated**, the server checks whether a migration is due on any database — the
control database or any target's `hunt.sqlite` (both chains, `controlMigrations.ts` and `migrations.ts`). If one is,
it backs up **every** database first, then migrates. A backup is also taken by `bit backup`.

- **How:** `VACUUM INTO` per file — a consistent copy taken while the database is open — into
  `~/.bit/backups/<UTC time>-v<version that last ran>/control.sqlite` and `…/targets/<id>/hunt.sqlite`, plus a
  `manifest.json` (version, time, reason `upgrade` or `manual`, file list with sizes).
- **Kept:** the last 5 upgrade backups and the last 5 manual ones; older ones are deleted by bit (they are bit's own
  files under its own folder).
- **Evidence and other target files are not copied.** Migrations touch databases only.
- **A failed backup stops startup** with a sentence; bit never migrates without its backup.
- **One upgrade backup per version change.** If a backup already exists for this from→to version pair, a restart does
  not take another — so `Restart=on-failure` looping on a failed start can never push out the backup taken before
  anything migrated. Pruning never deletes the newest backup of each version.
- **A failed migration:** a target whose `hunt.sqlite` fails to migrate is marked unavailable and the rest run, as
  today (`persistence/fleet.ts`); `status` and the startup log name it and the backup to restore. A failure of the
  **control** database's migration refuses to start, naming the backup, with an exit status the service treats as
  final (`RestartPreventExitStatus`), so systemd does not restart into it.
- `~/.bit/version` records the version that last ran, for the backup's name and for `status`.

**Restore is "undo an upgrade"**, not a general point-in-time rollback: it puts the databases back to how they were
just before a version change, to pair with reinstalling the previous version. Harness transcripts, evidence and target
folders are not rolled back. If the databases were written after the backup was taken (any change in the file since
the backup, e.g. work done under the new version), the CLI says so — newer agent sessions and targets created since
will not be known to the restored databases — and asks to confirm.

`bit restore <backup folder>` (server stopped) moves the current databases aside into
`backups/<time>-before-restore/`, then copies the backup's files into place. If the backup was taken under an older
version than the one installed, the CLI says so: starting will migrate it forward again (taking a fresh backup). To go
back to the older version: `bit upgrade releases/bit-<old>.tgz` after the restore. A newer database under older code
is refused at startup by the migrator (builder to confirm the existing refusal and its sentence).

### 5. The release script

`bun run release <version>` (semver, given by the operator):

1. Refuses on a dirty tree or a version that already has a tag.
2. Builds the web app (unminified — see §6) and the server (`main.js`, `claudeHistoryWorker.js`,
   `piBitTools.extension.js`), and the CLI.
3. Assembles a staging package `bit`: `package.json` with the version, `bin: { bit }`, and the server's external
   runtime dependencies pinned to the exact versions in `bun.lock` (`@anthropic-ai/claude-agent-sdk`, `effect`,
   `@effect/sql-sqlite-bun`, the Sentry SDK). Workspace packages (`@bit/contracts`, `@bit/prompts`, `@bit/env`) are
   bundled into the build, not installed. The version is stamped into the build (what makes it a release, §1).
4. **Smoke test:** installs the tarball into a throwaway prefix, starts `bit serve` on a throwaway config dir and
   port, checks health (with the version) and that `/` returns the web app, stops it, trashes the throwaway paths.
5. `bun pm pack` → `releases/bit-<version>.tgz`, a `.sha256`, and `releases/bit-<version>.md` with the commit and the
   `git log --oneline` since the previous release tag.
6. Tags the commit `bit-v<version>` locally (never pushed).

`releases/` is gitignored. Gates (typecheck, tests, review) stay where they are — on the work merged into develop; the
script does not re-run the full suite.

### 6. Error reporting

**Switch:** `BIT_ERROR_DSN` (catalogue entry: `secret` — read once and deleted from the environment, so no agent or
harness child can see it; `bitOnly`). Unset: nothing is sent, no SDK work is done. Only the release's `bit.env` sets it,
so dev, test and delegate runs never report (anti-goal 5). `BIT_ERROR_ENVIRONMENT` (default `release` in a release
build, `development` from source) lets a deliberate dev run report under its own environment.

**Server (`@sentry/bun`).** Initialised first thing at startup (before the layer graph), with `release: bit@<version>`
and `environment`.

- **Effect failures:** bit's failures mostly never become uncaught exceptions — Effect catches them and the code logs
  them (≈150 catch/log sites). So bit adds **one Effect logger** that forwards every log at **Warning and above** that
  carries a cause or an error to Rustrak as an event: Error/Fatal as `error`/`fatal`, Warning as `warning`. Each event
  carries the full pretty cause, the tagged error's fields, the log message, and the log's annotations and spans
  (target, goal, attempt, session ids…) as tags/context. Unhandled fiber defects reach the same logger.
- **Uncaught exceptions and rejections** outside Effect: the SDK's defaults.
- **HTTP:** a request that ends in a 5xx is reported with method, path, and the cause.
- **Harness failures** (a CLI or Pi process that dies, a turn that fails with a provider error, retries exhausted) are
  reported too, tagged `source: harness` and the instance id, so they can be filtered apart from bit's own bugs.
- **Everything about the error is sent** (operator). One exception, the orchestrator's call: **the process environment
  is not attached** — it can hold the operator's harness logins and has nothing to do with bit's errors.

**Web (`@sentry/svelte`).** Initialised at app start only when the server says reporting is on: a new authenticated
route returns `{ dsn, release, environment }` or nothing. Uncaught errors and rejections, Svelte errors, and failed API
calls the app shows the operator are reported, with the route and the request that failed.

- **Tunnel:** the browser posts envelopes to bit (`POST /api/errors`, behind the session guard). The server checks the
  envelope's DSN is the configured one and forwards the body to the DSN's host at `/api/<project>/envelope/`, without
  cookies. So only the server needs to reach Rustrak over the VPN, and a tablet that reaches bit can report.
- **Readable browser stacks:** the release builds the web app **unminified** (Rustrak does accept source maps, but
  uploading them needs a Rustrak API token and `sentry-cli`; unminified code gives readable frames with neither). Source
  map upload can be added later.

**Cron monitors.** bit has **one scheduled job today**: the goal loop's heartbeat (every 10 minutes per running goal,
`plan/goalLoop.ts`). Rustrak's documentation (rustrak.dev, "Crons") says it accepts the Sentry SDK's `check_in` items,
creates a monitor from the `monitor_config` the first check-in carries, and raises missed, timed-out and failed
statuses; not yet tried against the operator's instance. If creating from the check-in does not work there, the
fallback is the operator creating the monitor once in Rustrak's UI with the settings below.

- Monitor **`goal-loop`**, interval 10 minutes, margin 5 minutes, max runtime 10 minutes. Each 10-minute window, the
  server sends one check-in summing up that window's heartbeat ticks: `ok`, or `error` if any tick failed (the failure
  itself is also an error event). **When no goal is running it still checks in `ok`**, so a missed check-in means the
  server is down or its scheduler is stuck, not merely idle. One check-in per window keeps it well under the 6 per
  minute limit however many goals run.
- Known effect: **an intentional `bit stop` shows as missed** in Rustrak after the margin. Mute the monitor while bit
  is meant to be off. (`bit stop` cannot pause a monitor through the SDK.)
- Future scheduled jobs (the passive role, ~20 minutes, on hold) get a monitor of their own when built.
- Check-ins carry the same `environment`, so dev runs with a DSN keep their own monitor state.

### 7. Verification (for the builder)

- Unit/route tests: the folder split and the source-run guard; the static serving and the fallback; the backup's
  trigger (due migration → backup before migrate; none → no backup; failed backup → refusal); restore; the CLI's
  environment composition (catalogue names from `bit.env` only, shell for the rest, CC session vars dropped); the
  tunnel's DSN check; the logger forwarding (level, cause, annotations; no environment).
- Against a local Sentry-protocol recorder (a tiny HTTP server in the tests): events and check-ins arrive with the
  release, environment, cause and tags.
- Live, end to end: `bun run release 0.0.0-test`, install into a throwaway Bun global prefix, `bit start` on a
  throwaway `BIT_CONFIG_DIR` and port, log in, run one tiny goal on each harness, `bit status/logs/stop`, an upgrade to
  a second test version with a forced migration (backup taken, restore works). **Never** touch `~/.bit`, never install
  into the operator's real global prefix.
- Rustrak live: send one test error and one check-in under environment `test` to the operator's Rustrak if it is
  reachable from this machine; otherwise record that it was not and rely on the recorder.

## Left to the builder

- Exact module layout of the CLI and the release script; how the version is stamped into the build.
- How bundling the workspace packages while keeping npm dependencies external is expressed in `bun build`, and whether
  the Claude Agent SDK still finds its bundled CLI from the installed package (it must).
- Where the "migration due" check hooks in, given that target databases may open lazily — as long as no file is
  migrated before the backup.
- The exact Effect logger wiring and which existing log sites lack a cause and should carry one.
- The `bit.env` template text, and the `status` output format.

## Order of work

1. Release (§1–§5) — one project round with its review.
2. Error reporting and crons (§6) — a second round, after the first merges, so every event carries a version.
