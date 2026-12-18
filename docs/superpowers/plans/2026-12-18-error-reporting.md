# Error reporting and cron monitors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `BIT_ERROR_DSN` set, every error the server or web app meets reaches the operator's Rustrak with
everything about it and the release version, and the goal loop reports as a Rustrak cron monitor.

**Architecture:** `@sentry/bun` initialised before the layer graph; one Effect logger forwards Warning-and-above logs
that carry a cause; the browser's `@sentry/svelte` posts through an authenticated tunnel on bit's server, which alone
reaches Rustrak over the VPN; a `GoalLoopMonitor` sends one check-in per 10-minute window.

**Tech Stack:** `@sentry/bun`, `@sentry/svelte` (exact versions pinned in the package.json files), Effect v4 `Logger`,
`effect/http`.

**Spec:** `docs/superpowers/specs/2026-12-18-release-and-error-reporting-design.md` §6 and §7. **Starts after the
release plan (`2026-12-18-release.md`) is merged**: it uses `RELEASE_VERSION`, `released` and the release package.

## Global Constraints

- `BIT_ERROR_DSN`: catalogue entry, `secret: true` (read once, deleted from the environment), `bitOnly: true`, no
  default. Unset: no SDK is initialised and nothing is sent.
- `BIT_ERROR_ENVIRONMENT`: default `release` in a released build, `development` from source.
- `release: "bit@<RELEASE_VERSION>"`, or `"bit@source"` from source.
- Send everything about the error (operator). **Never attach the process environment.**
- Monitor slug `goal-loop`: `schedule { type: "interval", value: 10, unit: "minute" }`, `checkinMargin: 5`,
  `maxRuntime: 10`; one check-in per 10-minute window; `ok` when idle; `error` when any tick in the window failed.
- Browser tunnel: `POST /api/v1/errors`, session-guarded; forwards only an envelope whose header `dsn` equals the
  configured DSN, to `https://<host>/api/<project>/envelope/?sentry_key=<key>`, without cookies.
- The DSN never goes in git; it lives only in the release's `bit.env`. Contracts stay browser-safe (no Sentry import).
- Repo rules as in the release plan's Global Constraints (memory caps, `TMPDIR`, `bit-trash`, evidence folder).

## Review Focus

1. **Rustrak unreachable** (VPN down): startup not delayed, requests not slowed, shutdown waits at most 2 s
   (`Sentry.close(2000)`), and the SDK's own transport failure is **never** logged at Warning+ through the Effect
   logger (no feedback loop). → Task 2 test with the recorder stopped.
2. **A huge cause** (a 5 MB pretty cause or response body): each string field cut at 200 KB with
   `"[cut at 200 KB of <n> bytes]"`, so Rustrak never rejects the event as oversized. → Task 2 test.
3. **Tunnel misuse**: a different DSN in the envelope → 403; not logged in → 401; a body over 1 MB → 413; a first line
   that is not JSON → 400; nothing forwarded in any of them. → Task 4 tests.
4. **A login expiring while the web app keeps reporting**: tunnel 401s are dropped quietly, never shown to the
   operator as an error and never reported again (no loop). → Task 5 test.
5. **Many goals ticking at once / a server stopped mid-window**: still one check-in per window; the partial window is
   not sent on shutdown (a deliberate stop shows as missed, per spec). → Task 6 tests.

---

### Task 1: Settings and the recorder

**Files:**

- Modify: `packages/env/src/catalogue.ts` (`BIT_ERROR_DSN`, `BIT_ERROR_ENVIRONMENT`), `.env.example`, `turbo.json`
  `dev.passThroughEnv`
- Create: `apps/server/src/errors/recorder.ts` (test helper: a `Bun.serve` on an ephemeral port that stores every
  envelope it receives, parsed into header + items)
- Test: `packages/env/src/load.test.ts`, `apps/server/src/errors/recorder.test.ts`

**Interfaces:**

- Produces: `CATALOGUE.errorDsn`, `CATALOGUE.errorEnvironment`; `startRecorder(): Promise<{ dsn: string; envelopes: () => readonly RecordedEnvelope[]; stop: () => void }>`
  with `RecordedEnvelope { header: Record<string, unknown>; items: { type: string; payload: unknown }[] }`.

- [ ] **Step 1: Failing tests:** `BIT_ERROR_DSN` is deleted from the passed environment after loading; a malformed
      DSN (no key, no project id) is a problem naming the variable without echoing the value; environment defaults
      `release`/`development` by the `released` flag. Recorder round-trip test.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS. **Step 5: Commit** `feat(env,server): error-reporting settings and a local envelope recorder for tests`.

### Task 2: Server SDK and the Effect logger

**Files:**

- Create: `apps/server/src/errors/reporting.ts`; Test: `apps/server/src/errors/reporting.test.ts`
- Modify: `apps/server/package.json` (`@sentry/bun` exact version), `apps/server/src/main.ts` (init right after
  `settingsOrExit`, logger layer into the program, `Sentry.close(2000)` on shutdown),
  `apps/server/src/http/serverFaults.ts:153-160` (log the 5xx with its cause object and `method`/`path` annotations)

**Interfaces:**

- Consumes: `RELEASE_VERSION`, `CATALOGUE.errorDsn/errorEnvironment`.
- Produces: `initErrorReporting(input: { dsn: string | undefined; release: string; environment: string }): ErrorReporter | undefined`;
  `interface ErrorReporter { captureLog(entry: ReportedLog): void; checkIn(...): void; close(ms: number): Promise<void> }`;
  `reportingLogger(reporter: ErrorReporter): Logger.Logger<unknown, void>`; `reportingLayer(reporter | undefined): Layer.Layer<never>`
  (empty when undefined). `ReportedLog` carries level, message, cause, annotations, spans.
- Mapping: Fatal → `fatal`, Error → `error`, Warning → `warning`; only logs carrying a non-empty cause or an `Error`
  value. Event: `message`, `exception` from the squashed cause, `extra.cause` = `Cause.pretty`, tagged-error fields in
  `contexts.error`, string annotations as `tags`, others and spans in `contexts.bit`. Strings cut at 200 KB.
  `beforeSend` deletes any `contexts.env`/`extra.env`. The SDK's own transport errors go to `console.warn`, never the
  Effect logger. Verify the Effect v4 `Logger` API against installed types.

- [ ] **Step 1: Failing tests** against the recorder: `Effect.logError("x", cause)` with annotations
      `{ targetId, goalId }` → one event, level `error`, release, environment, tags, `extra.cause` contains the failure;
      `Effect.logWarning` with a cause → `warning`; `Effect.logInfo` and a Warning without cause → nothing; an
      `Effect.die` reaching the runtime → `fatal` or `error` with the defect; a marker variable set in `process.env` is
      absent from every envelope byte; a 5 MB message is cut; recorder stopped → the logged effect completes in < 100 ms
      and no further log is emitted; `initErrorReporting({ dsn: undefined })` → `undefined` and no envelope ever.
      A 5xx route test: the event carries `method` and `path`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS. **Step 5: Commit** `feat(server): report Warning-and-above failures, uncaught errors and 5xx to Rustrak`.

### Task 3: Harness failures tagged `source: harness`

**Files:** Modify the harness failure log sites — process death and provider/turn failures and exhausted retries — in
`apps/server/src/harness/claudeCodeClient.ts`, the Pi driver files under `apps/server/src/harness/`, and
`processExit.ts`: wrap each in `Effect.annotateLogs({ source: "harness", instance: <instance id> })` and make sure the
log carries the cause. Test: `apps/server/src/errors/harnessTags.test.ts`.

- [ ] **Step 1: Failing test:** a fake CC process exiting non-zero (the existing fake-CLI fixture) → one recorded event
      tagged `source: harness` and the instance id; a bit failure elsewhere carries no `source: harness`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS. **Step 5: Commit** `feat(server): harness failures reported, tagged source: harness`.

### Task 4: Web config route and the tunnel

**Files:**

- Modify: `packages/contracts/src/api.ts` (authenticated `GET /api/v1/error-reporting` →
  `{ dsn: string; release: string; environment: string } | null`, in the session-guarded group)
- Modify: `apps/server/src/http/browserApi.ts` (handler)
- Create: `apps/server/src/http/errorTunnel.ts` (`errorTunnelRoutes(input: { dsn: string | undefined; fetch?: typeof fetch }): ControlPlaneRoutes`,
  bearer resolved through `BrowserSessions` like the API guard); Test: `errorTunnel.test.ts`
- Modify: `apps/server/src/main.ts` (merge into `extraRoutes`)

- [ ] **Step 1: Failing tests:** config route `null` without a DSN, the triple with one, 401 without a session; tunnel
      forwards a valid envelope byte-for-byte to the recorder's `/api/<project>/envelope/?sentry_key=<key>` without
      `Cookie`/`Authorization`; the four refusals in Review Focus 3, each with nothing forwarded; DSN unset → 404.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS. **Step 5: Commit** `feat(server,contracts): browser error reporting config and authenticated tunnel`.

### Task 5: Web SDK

**Files:**

- Modify: `apps/web/package.json` (`@sentry/svelte` exact version)
- Create: `apps/web/src/lib/errorReporting.ts` (`startErrorReporting(config, token: () => string | undefined): void`,
  `reportApiFailure(error: unknown, request: { method: string; path: string }): void` — a no-op before start)
- Create: `apps/web/src/hooks.client.ts` (`handleError` → capture)
- Modify: `apps/web/src/routes/+layout.svelte` or the login flow (fetch the config after login, start once),
  `apps/web/src/lib/client.ts` (where an API failure is shown to the operator, call `reportApiFailure`)
- Test: `apps/web/src/lib/errorReporting.test.ts`

- [ ] **Step 1: Failing tests:** `Sentry.init` receives `tunnel: "/api/v1/errors"`, release, environment and a
      transport `Authorization: Bearer <token>` header read at send time; `startErrorReporting` twice initialises once;
      `reportApiFailure` before start sends nothing; a tunnel 401 is not surfaced to the UI and not reported.
- [ ] **Step 2–4:** run (DOM suite, 1G cap) → FAIL, implement, run → PASS; `bun run build` web still unminified.
- [ ] **Step 5: Commit** `feat(web): report browser errors through bit's tunnel`.

### Task 6: The goal-loop cron monitor

**Files:**

- Create: `apps/server/src/errors/goalLoopMonitor.ts`; Test: `goalLoopMonitor.test.ts`
- Modify: `apps/server/src/plan/goalLoop.ts` (each heartbeat tick calls `recordTick`), `apps/server/src/main.ts`
  (provide the service; a no-op one without a DSN)

**Interfaces:**

- Produces: `class GoalLoopMonitor extends Context.Service` with `recordTick(result: "ok" | "error"): Effect<void>`;
  `GoalLoopMonitor.layer(reporter: ErrorReporter, windowMs = 600_000)` forks one fiber that, every window, sends
  `checkIn({ monitorSlug: "goal-loop", status }, { schedule: { type: "interval", value: 10, unit: "minute" }, checkinMargin: 5, maxRuntime: 10 })`;
  `GoalLoopMonitor.noop`.

- [ ] **Step 1: Failing tests** (`TestClock`, recorder): no ticks for one window → one `ok`; 50 ticks from 5 goals in a
      window → one check-in; one failed tick → `error`; the next window back to `ok`; scope closed mid-window → no
      check-in sent for the partial window; the check-in carries `environment` and the `monitor_config` above.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS. **Step 5: Commit** `feat(server): goal-loop cron monitor, one check-in per 10-minute window`.

### Task 7: Release package and live check

**Files:** `scripts/release.ts` needs no change if it copies the server's dependencies (verify `@sentry/bun` lands in
the package's `dependencies`); `docs/release.md` (setting `BIT_ERROR_DSN` in `bit.env`; mute `goal-loop` while bit is
meant to be off).

- [ ] **Step 1:** build `0.0.0-test.3`, install into a throwaway prefix, start on a throwaway config dir with
      `BIT_ERROR_DSN` pointing at a local recorder: a forced server error, a browser error (CDP), a 5xx and one window's
      check-in all arrive with release `bit@0.0.0-test.3`; agents' `/proc/<pid>/environ` lacks `BIT_ERROR_DSN`.
- [ ] **Step 2:** if `errors.poppynz.com` answers from this machine, send one test error and one check-in under
      environment `test` with the operator's DSN (given in the brief, never written to git or evidence); record whether the
      monitor was created from the check-in. Unreachable → record that and rely on the recorder.
- [ ] **Step 3:** clean up (test tags, throwaway prefixes, units). **Step 4: Commit** docs.
