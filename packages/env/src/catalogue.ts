/**
 * Every environment variable bit reads, in one place.
 *
 * **This is the single source of truth.** The server's composition root loads it once
 * (`load.ts`); the Vite dev proxy loads the two entries it needs; the scrub list a Claude
 * Code CLI's environment is cleaned with is {@link BIT_ONLY_NAMES}; `turbo.json`'s
 * `dev.passThroughEnv` and the repository's `.env.example` are checked against it by test.
 * Before this package the list was kept by hand in three places and held together by
 * tests that scanned source text, which found a missing name only after somebody had
 * already forgotten it.
 *
 * **Server-side only.** `load.ts` beside it reads and *deletes from* `process.env`, and
 * nothing in a browser should be shaped by which variables a server process reads.
 * ESLint's browser-safety boundary refuses an import of `@bit/env` from `apps/web` and
 * `@bit/contracts`; `apps/web/vite.config.ts` runs in Node and is the one exception.
 *
 * ## What an entry says
 *
 * - `name`: the variable.
 * - `type`: how its value is read. A value that does not read as its type **stops
 *   startup**, with a sentence naming the variable, the value and what was expected. This
 *   replaced "log and use the default" (goal-loop slice 1): a mistyped ceiling that is
 *   silently replaced by the default leaves an operator wondering why raising it changed
 *   nothing, and the log line saying so scrolls away under everything a boot prints.
 * - `default`: what an **unset** variable means. An empty value counts as unset, which is
 *   what lets `.env.example`'s `NAME=` lines be copied as they are.
 * - `description`: one line, for `.env.example` and for the startup refusal.
 * - `secret`: read once, then **deleted from `process.env`** (see {@link BIT_PASSWORD}'s
 *   entry for why the deletion is the point).
 * - `bitOnly`: never handed to a harness child. Every entry today is, because every one
 *   names something about this process and nothing about an agent; the flag exists so an
 *   entry that is not would have to say so.
 *
 * The longer comment on an entry is the *why*: why a limit exists, why its default is what
 * it is. Those used to sit beside the hand-written parsers in `apps/server/src/main.ts`.
 */

import { join } from "node:path";

/** How a variable's text becomes a value. */
export type EnvType =
  | { readonly kind: "string" }
  | { readonly kind: "path" }
  | { readonly kind: "port" }
  | { readonly kind: "address" }
  | { readonly kind: "positiveInteger" }
  | { readonly kind: "flag" }
  | { readonly kind: "dsn" }
  | {
      readonly kind: "enumList";
      readonly choices: readonly string[];
      /**
       * Entries an earlier build accepted and this one does not, each with the sentence that
       * says what to use instead (goal port W1, C1 review nit). Still refused.
       */
      readonly retired?: Readonly<Record<string, string>> | undefined;
    }
  | { readonly kind: "continuation" };

/**
 * A default that depends on where the process runs, with the text that describes it.
 *
 * `HUNT_ROOT` defaults to a directory under the working directory and `WORKSPACE_ROOT` to
 * the operator's home: neither can be a literal, and `.env.example` still has to say what
 * an unset one means.
 */
export interface ComputedDefault<T> {
  /**
   * The default here, or `undefined` for "no default here": the variable has to be set.
   * `BIT_CONFIG_DIR` from source is the case (see its entry).
   */
  readonly compute: (context: DefaultContext) => T | undefined;
  readonly shown: string;
  /**
   * What the refusal says was expected when {@link compute} found no default. Only on an
   * entry whose default can be missing.
   */
  readonly whenMissing?: string;
}

/** What a computed default may look at. Passed in, so a test can set it. */
export interface DefaultContext {
  readonly cwd: string;
  readonly home: string | undefined;
  /**
   * Whether this process is a released build (the release stamps a version in, which a
   * source run does not have). Only a released build may fall back to `~/.bit`.
   */
  readonly released: boolean;
  /**
   * `BIT_CONFIG_DIR` as resolved before the other entries, or `undefined` when it is not
   * asked for or could not be resolved. `HUNT_ROOT`'s default is under it.
   */
  readonly configDir: string | undefined;
}

export interface EnvEntry<T, HasDefault extends boolean = boolean> {
  readonly name: string;
  readonly type: EnvType;
  readonly default: HasDefault extends true
    ? T | ComputedDefault<T>
    : undefined;
  readonly description: string;
  readonly secret: boolean;
  readonly bitOnly: boolean;
  /**
   * Another variable that, set to anything but the empty string, makes this one **not
   * read at all**: its value is `undefined` and a malformed one is not a problem, since
   * nothing would act on it. Only on an entry with no default. `ignoredSettings` says which
   * were set and ignored, for the startup line that says so.
   */
  readonly ignoredWhenSet?: string;
  /** Phantom: the value's type, carried for {@link Settings}. */
  readonly _value?: T;
}

const entry = <T, const D extends boolean>(
  spec: Omit<EnvEntry<T, D>, "_value">,
): EnvEntry<T, D> => spec as EnvEntry<T, D>;

const string = { kind: "string" } as const satisfies EnvType;
const path = { kind: "path" } as const satisfies EnvType;
const port = { kind: "port" } as const satisfies EnvType;
const address = { kind: "address" } as const satisfies EnvType;
const positiveInteger = { kind: "positiveInteger" } as const satisfies EnvType;
const flag = { kind: "flag" } as const satisfies EnvType;
const continuation = { kind: "continuation" } as const satisfies EnvType;
const dsn = { kind: "dsn" } as const satisfies EnvType;

const MiB = 1024 * 1024;

/** `HARNESS`'s accepted entries: each driver this build has, and `0` for none. */
export const HARNESS_CHOICES = ["claude-code", "0"] as const;
export type HarnessChoice = (typeof HARNESS_CHOICES)[number];

/** `CONTINUATION`'s reading: `unset` stores nothing and the stored setting decides. */
export type ContinuationSetting = "unset" | "on" | "off";

/**
 * The server password an operator may set.
 *
 * Named after this application rather than after a harness: it guards bit's own browser API
 * and nothing else.
 *
 * **Read and removed from this process's environment**, and the removal is the point, not
 * a tidy-up. This server spawns an agent that runs model-chosen shell commands, and a
 * child inherits its parent's environment — so a password left in `process.env` is a
 * password the worker can read out of its own environment with `env`, and from there
 * present to our own browser API.
 *
 * Deleting at load rather than scrubbing at each spawn site is deliberate: a list of spawn
 * sites to remember is a list somebody will fail to add to. The spawn sites that start an
 * agent today scrub as well — the Claude Code CLI and Pi get their environment less every
 * `bitOnly` name here (`harness/agentEnvironment.ts`), this one among them — but the
 * deletion is what covers whichever spawn site is added next.
 *
 * **With one Bun-shaped exception, measured on Bun 1.4.3 (goal-loop slice 1's live
 * check):** `Bun.spawn` and `Bun.spawnSync` *without* an `env` option hand the child the
 * environment this process was **started** with, so a deleted variable is still there —
 * a child spawned that way from the running server had `BIT_PASSWORD` in its
 * `/proc/<pid>/environ`. `node:child_process` and `Bun.spawn({ env: process.env })` see
 * the deletion. So the deletion covers the next spawn site only if it passes an `env`;
 * `apps/server/src/mainEnvironment.test.ts` refuses a `Bun.spawn` in the server's own code
 * that does not, and `load.test.ts` pins the Bun behaviour so a release that changes it is
 * noticed.
 *
 * **Set, it becomes the stored password** (release design §3, 2026-12-18): its argon2id
 * hash replaces whatever `control.sqlite` holds, so setting it once is enough and later
 * boots without it keep it — which is also how a forgotten password is reset. Until the
 * release it won on every boot and was never stored. **Unset keeps the stored one**;
 * nothing stored and unset generates one, stored as a hash and shown once (a released
 * build writes it to `<BIT_CONFIG_DIR>/first-password`, mode 0600, for `bit start` to print
 * and delete, so it does not sit in the journal).
 *
 * **An empty value is not a password**: it would be one that opens everything, so it
 * reads as unset, and is deleted all the same.
 */
const BIT_PASSWORD = entry<string, false>({
  name: "BIT_PASSWORD",
  type: string,
  default: undefined,
  description:
    "Sets the browser password: stored, so later starts without it keep it. Unset: the stored one stays; with none stored, one is generated and shown once.",
  secret: true,
  bitOnly: true,
});

/**
 * Where the Vite dev server forwards `/api`: a whole origin, for a control plane on
 * another host. Read by `apps/web/vite.config.ts` only.
 *
 * The browser reaches the control plane **same-origin** — through that proxy in
 * development — so this is the only thing that decides which fleet a dev browser talks
 * to. Unset, the proxy targets `http://127.0.0.1:<PORT>`, so `PORT=3100 bun run dev` moves
 * both halves together.
 */
const BIT_SERVER_URL = entry<string, false>({
  name: "BIT_SERVER_URL",
  type: string,
  default: undefined,
  description:
    "Dev only: the origin Vite proxies /api to. Unset: http://127.0.0.1:<PORT>.",
  secret: false,
  bitOnly: true,
});

/**
 * Where this installation keeps its own data (release design §1): `control.sqlite`, bit's
 * `skills/`, the records of the processes it owns (`harness/owned-processes/`), its
 * `backups/` and the `version` that last ran here. The default `HUNT_ROOT` is under it.
 *
 * **`~/.bit` only in a released build.** A server started from source with this unset
 * refuses to start, naming it: the released build is the operator's real data, and a
 * delegate's or a test's server that fell back to it would write into it. The release
 * script stamps a version into the build (`apps/server/src/release.ts`), which is how the
 * loader is told it may fall back (`LoadOptions.released`). `bun run dev` sets it to the
 * dev folder (`scripts/dev.ts`).
 *
 * `bitOnly`, not secret: a path an agent has no use for.
 */
const BIT_CONFIG_DIR = entry<string, true>({
  name: "BIT_CONFIG_DIR",
  type: path,
  default: {
    compute: ({ home, cwd, released }) =>
      released ? join(home ?? cwd, ".bit") : undefined,
    shown: "~/.bit in a release; must be set when bit runs from source",
    whenMissing: "a folder — bit run from source never falls back to ~/.bit",
  },
  description:
    "This installation's own folder: control.sqlite, skills, process records, backups. Holds HUNT_ROOT by default.",
  secret: false,
  bitOnly: true,
});

/**
 * Where the target folders live: one folder per target (`<HUNT_ROOT>/<id>/hunt.sqlite`, its
 * evidence, planning, goal and import folders).
 *
 * A directory, not a file. There is deliberately no in-memory default — the layout is a
 * filesystem guarantee, and an in-memory fleet would be a different thing wearing the same
 * name. The default is `<BIT_CONFIG_DIR>/targets`, so `BIT_CONFIG_DIR=X` alone is exactly
 * the layout a fleet root `X` had before the release split the two (control data at `X`,
 * targets under `X/targets`).
 */
const HUNT_ROOT = entry<string, true>({
  name: "HUNT_ROOT",
  type: path,
  default: {
    compute: ({ configDir }) =>
      configDir === undefined ? undefined : join(configDir, "targets"),
    shown: "<BIT_CONFIG_DIR>/targets",
  },
  description: "The target folders: one folder per target lives under it.",
  secret: false,
  bitOnly: true,
});

/**
 * The only directory the browser's folder picker may look inside.
 *
 * The default is the operator's home directory, because that is where the folders a local
 * single-operator tool is pointed at actually live — and the working directory if there is
 * no `HOME`. It is not the fleet root: the fleet root holds what we recorded, and the
 * picker is for choosing what to record *about*.
 */
const WORKSPACE_ROOT = entry<string, true>({
  name: "WORKSPACE_ROOT",
  type: path,
  default: {
    compute: ({ cwd, home }) => home ?? cwd,
    shown: "$HOME (the working directory if HOME is unset)",
  },
  description: "The folder picker's root.",
  secret: false,
  bitOnly: true,
});

/**
 * The control plane's port. Read by the server for its listener and by the Vite dev proxy
 * for its target, so one variable moves both.
 *
 * 9292 is the release's port (release design §1); `bun run dev` sets 3000 itself
 * (`scripts/dev.ts`), so the dev routine is unchanged.
 */
const PORT = entry<number, true>({
  name: "PORT",
  type: port,
  default: 9292,
  description: "The control plane's port; the Vite dev proxy follows it.",
  secret: false,
  bitOnly: true,
});

/**
 * Where the control plane listens (round "lan", 2026-12-19). **Unset: `127.0.0.1` only**,
 * which is the release's default and `bun run dev`'s, so nothing on the network can reach
 * bit unless the operator asks.
 *
 * - `0.0.0.0` listens on every IPv4 interface, `::` on every interface; either lets the
 *   operator's tablet on the home network open the web app.
 * - Another address listens on that one interface, **and on `127.0.0.1` beside it**.
 *
 * An IP address only: a name such as `localhost` or the machine's hostname is refused,
 * since what it resolves to can change under the operator and an address is what is
 * bound. Named `BIT_HOST` rather than `HOST` because zsh sets `HOST` to the machine's name
 * in every shell: read as the listener's address, that would expose a dev run to the
 * network without anyone having asked.
 *
 * Exposed, the listener serves a peer on the network the web app, the browser API and
 * health only; every route an agent calls answers loopback alone (`apps/server/src/http/
 * networkReach.ts`). It is plain HTTP: the page and the password cross the network
 * unencrypted (`docs/release.md`).
 */
const BIT_HOST = entry<string, false>({
  name: "BIT_HOST",
  type: address,
  default: undefined,
  description:
    "Where the server listens. Unset: 127.0.0.1 only. 0.0.0.0 (or ::) lets other computers on the network open the web app; plain HTTP.",
  secret: false,
  bitOnly: true,
});

/**
 * Which agent harnesses this server drives, as a comma-separated list in preference order.
 *
 * Unset means **every driver this build has**; `0` means none, and every start is refused
 * by name. The mapping and its reasons are on `apps/server/src/run/model.ts`. An entry
 * this build does not have **stops startup**: a typo in a deployment variable that quietly
 * ran a different agent than the operator named is the kind of thing nobody finds until
 * they read the evidence. **Not read at all while `HARNESS_INSTANCES` is set** (that file
 * names the instances then), so a malformed value is only reported as ignored.
 */
const HARNESS = entry<readonly HarnessChoice[], false>({
  name: "HARNESS",
  type: {
    kind: "enumList",
    choices: HARNESS_CHOICES,
    retired: {
      opencode:
        "OpenCode was removed from bit: name claude-code here, or configure Pi through HARNESS_INSTANCES; what ran on OpenCode stays readable",
    },
  },
  default: undefined,
  description:
    "Harnesses to drive, comma-separated in preference order (claude-code; 0 for none). Unset: all.",
  secret: false,
  bitOnly: true,
  // The instance file names the harnesses then, so this one is not read: a typo in a
  // variable nothing acts on must not stop the server (goal port P1 review, L4).
  ignoredWhenSet: "HARNESS_INSTANCES",
});

/**
 * The file naming every harness instance this server drives, when the operator configures
 * them rather than taking one stock instance per driver.
 *
 * A path, read once at startup by `apps/server/src/harness/instanceConfig.ts`, which owns
 * the file's shape and refuses a file it cannot use with one sentence naming the field.
 * **Set, it decides and `HARNESS` is ignored** (the startup line says so). The file holds
 * paths and labels, never a key: an instance's credentials stay in its own config folder.
 *
 * `bitOnly` like every other entry: the path says nothing an agent needs, and a child that
 * could read it could read which other providers' folders this server holds.
 */
const HARNESS_INSTANCES = entry<string, false>({
  name: "HARNESS_INSTANCES",
  type: path,
  default: undefined,
  description:
    'A JSON file of harness instances, in preference order: ids, names, folders and models ({"instances":[{"id":"claude-code","driver":"claude-code"}]}). Set: HARNESS is ignored.',
  secret: false,
  bitOnly: true,
});

/**
 * Startup reconciliation: attempts and planner rounds a previous process left `running`
 * are reconciled against the harness before work is dispatched. Off is for an operator
 * who wants to inspect the rows first; it also skips releasing orphaned intent claims.
 */
const RECONCILE_ON_START = entry<boolean, true>({
  name: "RECONCILE_ON_START",
  type: flag,
  default: true,
  description:
    "Reconcile what a previous process left running, at startup. 0 to inspect the rows first.",
  secret: false,
  bitOnly: true,
});

/**
 * Writes the global continuation setting.
 *
 * `0`/`off` stores `off`; `1`/`on` stores `on`. It is how the switch is *set* on a build
 * with no screen for it, exactly as `BIT_PASSWORD` is how the browser password is set — and
 * like that one, what is stored in `control.sqlite` is what later boots read, so it only
 * has to be passed once. Unset stores nothing and the stored setting decides.
 *
 * **A value that is neither stops startup**, and nothing is stored: a server that cannot
 * tell what it was told does not prompt a model (S7.4, "never resume on a guess"). Storing
 * the odd value instead would make the mistake permanent. (Until goal-loop slice 1 this
 * skipped continuation for the boot and carried on; it now follows every other variable.)
 */
const CONTINUATION = entry<ContinuationSetting, true>({
  name: "CONTINUATION",
  type: continuation,
  default: "unset",
  description:
    "Store the continue-after-restart switch: on/1 or off/0. Unset: the stored setting decides.",
  secret: false,
  bitOnly: true,
});

/**
 * Continuation for this boot only.
 *
 * Off skips the whole continuation pass without storing anything, for an operator who wants
 * to look at what the sweep did before a model is prompted. The sibling of
 * `RECONCILE_ON_START` and deliberately not the same variable: skipping reconciliation
 * leaves rows lying, while skipping this only means nothing is picked back up — and the
 * queued rows are still there on the next boot.
 */
const CONTINUE_ON_START = entry<boolean, true>({
  name: "CONTINUE_ON_START",
  type: flag,
  default: true,
  description:
    "Continue interrupted work at startup. 0 skips it for this boot; queued rows stay queued.",
  secret: false,
  bitOnly: true,
});

/**
 * How many intents one planner round may add.
 *
 * **Five by default**, a starting point rather than a finding. It is read with the rest of
 * the server's configuration and written onto each round's row — so the limit a round was
 * opened under is a fact about that round and not about whatever this variable happens to
 * say later. **`create_exploration_intent` is what enforces it**, inside the write transaction (the
 * spec's decision 10): `addRoundIntent` re-reads the round's budget and its count in the
 * same transaction as the insert, and refuses `budget_spent` naming what to do instead.
 *
 * A budget is a ceiling on writes, and a ceiling nobody can read is worse than the
 * default — so a value that is not a positive whole number stops startup rather than
 * opening rounds with a budget of `NaN`.
 */
const PLANNER_ROUND_BUDGET = entry<number, true>({
  name: "PLANNER_ROUND_BUDGET",
  type: positiveInteger,
  // A ceiling since goal-loop slice 4a: a round's limit is its goal's "Intents per round"
  // (1–50), and this only caps it. 50 is that setting's own maximum, so by default it caps
  // nothing.
  default: 50,
  description:
    "The most intents one planner round may promote, whatever a goal's Intents per round says.",
  secret: false,
  bitOnly: true,
});

/**
 * The ceiling on a rendered goal briefing, in characters.
 *
 * **320 000 by default.** It is a bound on the planner's whole input: a goal briefing
 * omits nothing, so the only thing standing between a long investigation and a prompt no
 * provider will take is this number. Above it the briefing is **refused naming both
 * figures** rather than shortened, because a planner given a silently shorter brief would
 * reason from a gap it cannot see. The figure is roughly the order of a long-context window
 * once a character is taken as a fraction of a token, and it is set where a brief that
 * large is a signal about the goal rather than a limit anybody is expected to hit.
 *
 * **Characters, not tokens, and that is an approximation stated as one.** No tokenizer
 * exists on this seam — the brief is tokenised inside whichever provider the round's
 * harness is pointed at, under a vocabulary this process does not have.
 *
 * A ceiling of `NaN` would refuse every briefing, including the ones nowhere near it, so a
 * malformed value stops startup.
 */
const GOAL_BRIEFING_MAX_CHARS = entry<number, true>({
  name: "GOAL_BRIEFING_MAX_CHARS",
  type: positiveInteger,
  default: 320_000,
  description:
    "The ceiling on a goal briefing, in characters. Over it, a briefing is refused, never shortened.",
  secret: false,
  bitOnly: true,
});

/**
 * A test seam: the goal loop's heartbeat, in milliseconds (goal-loop slice 6c).
 *
 * With "Plan automatically" on, a running goal starts a planner round ten minutes after its
 * last round ended. Ten minutes is the operator's decision and a constant; this exists only
 * so a live check can watch a heartbeat round in a minute rather than ten. Unset in every
 * real run, and — like every entry here — never handed to a harness child.
 */
const BIT_ROUND_HEARTBEAT_MS = entry<number, true>({
  name: "BIT_ROUND_HEARTBEAT_MS",
  type: positiveInteger,
  default: 600_000,
  description:
    "Test seam: the goal loop's heartbeat in milliseconds (ten minutes). Leave unset.",
  secret: false,
  bitOnly: true,
});

/**
 * How long a goal's running agents get to wind down (slice 6d, bug-forge B): after Pause, End
 * goal, Mark as complete or the planner's Met / Not met, every running worker attempt and a
 * planner round's running stage are asked to wrap up, and each is force-stopped this long
 * after it was asked. Five minutes is the operator's decision; a shorter window is for tests
 * and live checks. The clock is counted from the moment recorded in the target's database,
 * so a restart does not restart it.
 */
const GOAL_WIND_DOWN_MS = entry<number, true>({
  name: "GOAL_WIND_DOWN_MS",
  type: positiveInteger,
  default: 300_000,
  description:
    "How long a paused or ended goal's running agents get to wind down before they are force-stopped, in milliseconds (five minutes).",
  secret: false,
  bitOnly: true,
});

/**
 * How long one run of the triager may take (findings loop F4): a worker's positive is
 * checked while its `record_observation` call waits, and a check that gives no verdict in
 * this long leaves the positive recorded as awaiting one. Four minutes: under the limits
 * either harness holds a silent tool call to (measured, `apps/server/src/run/triage.ts`),
 * and under a goal's wind-down window. A shorter budget is for tests and live checks.
 */
const TRIAGE_BUDGET_MS = entry<number, true>({
  name: "TRIAGE_BUDGET_MS",
  type: positiveInteger,
  default: 240_000,
  description:
    "How long a triager may take to check one positive before it is recorded as awaiting a check, in milliseconds (four minutes).",
  secret: false,
  bitOnly: true,
});

/**
 * How long a worker's `await_report_verdict` holds before it answers "still reviewing"
 * (findings loop F6b-1; five minutes since F6c). After it the worker ends its turn and is
 * parked until the verdict wakes it. A variable so a live check can shorten the hold
 * without a build.
 */
const REPORT_VERDICT_HOLD_MS = entry<number, true>({
  name: "REPORT_VERDICT_HOLD_MS",
  type: positiveInteger,
  default: 300_000,
  description:
    "How long a worker's wait for its report's verdict holds before it answers that the report is still under review, in milliseconds (five minutes). After it the worker ends its turn and its attempt is parked until the verdict wakes it.",
  secret: false,
  bitOnly: true,
});

/**
 * How long a goal chat may go unused before bit closes its session and ends its agent
 * process; the next message reopens the same conversation. One hour: Claude Code's prompt
 * cache lasts that long, so a chat closed then has nothing left in it to lose. A shorter
 * time is for live checks.
 */
const GOAL_CHAT_IDLE_MS = entry<number, true>({
  name: "GOAL_CHAT_IDLE_MS",
  type: positiveInteger,
  default: 3_600_000,
  description:
    "How long a goal chat may go unused before its agent process is ended, in milliseconds (one hour). The next message reopens the same conversation.",
  secret: false,
  bitOnly: true,
});

/*
 * The upload caps (A6 F9). Enforced on the server and **nowhere else** — the browser is
 * not told these figures, so there is no second copy to drift — and a file over one is
 * refused with the figure in the sentence, so an operator can tell whether to send less or
 * raise the number. A cap of `NaN` refuses everything, including the uploads nowhere near
 * the limit, so a malformed value stops startup.
 */

/**
 * Per file: 50 MiB (T3's `PROVIDER_SEND_TURN_MAX_FILE_BYTES`). Was 10 MiB when the goal
 * attach route (retired in U13) was the only upload; the variable is the same.
 */
const UPLOAD_MAX_BYTES = entry<number, true>({
  name: "UPLOAD_MAX_BYTES",
  type: positiveInteger,
  default: 50 * MiB,
  description: "Upload cap per file, in bytes.",
  secret: false,
  bitOnly: true,
});

/** Per message: 100 files (T3's `PROVIDER_SEND_TURN_MAX_ATTACHMENTS`). */
const UPLOAD_MAX_FILES = entry<number, true>({
  name: "UPLOAD_MAX_FILES",
  type: positiveInteger,
  default: 100,
  description: "Upload cap per message, in files.",
  secret: false,
  bitOnly: true,
});

/**
 * Per image: 10 MiB (T3's `PROVIDER_SEND_TURN_MAX_IMAGE_BYTES`). An image is a file too,
 * so the cap in force is the smaller of this and `UPLOAD_MAX_BYTES`.
 */
const UPLOAD_MAX_IMAGE_BYTES = entry<number, true>({
  name: "UPLOAD_MAX_IMAGE_BYTES",
  type: positiveInteger,
  default: 10 * MiB,
  description:
    "Upload cap per image, in bytes (the smaller of this and UPLOAD_MAX_BYTES applies).",
  secret: false,
  bitOnly: true,
});

/**
 * Per request, all files together: 100 MiB.
 *
 * Not one of T3's figures, because T3 stages each file on disk before the message and bit
 * reads a request into memory: this is the memory a request can hold. It is under Bun's
 * own request-body ceiling of 128 MiB, and the listener's body ceiling follows it when an
 * operator raises it past that.
 */
const UPLOAD_MAX_TOTAL_BYTES = entry<number, true>({
  name: "UPLOAD_MAX_TOTAL_BYTES",
  type: positiveInteger,
  default: 100 * MiB,
  description: "Upload cap per request, all files together, in bytes.",
  secret: false,
  bitOnly: true,
});

/**
 * Where errors are reported: the operator's Rustrak, a Sentry-protocol server (release
 * design §6). **Unset: nothing is reported** and no SDK is started, on the server or in
 * the browser.
 *
 * Only the release's `bit.env` sets it, so a dev run, a test or a delegate's server never
 * reports. **Secret**, for the reason `BIT_PASSWORD` is: read once and deleted from this
 * process's environment, so no agent can read the reporting address out of its own `env`
 * (the design's anti-goal 4). A malformed one — no key, no project id — stops startup and
 * the refusal never shows it.
 */
const BIT_ERROR_DSN = entry<string, false>({
  name: "BIT_ERROR_DSN",
  type: dsn,
  default: undefined,
  description:
    "Where errors are reported: a Sentry-protocol DSN (the operator's Rustrak). Unset: nothing is reported.",
  secret: true,
  bitOnly: true,
});

/**
 * The environment errors and the goal loop's check-ins are reported under. A released
 * build reports as `release`, a run from source as `development`, so a deliberate dev run
 * with a DSN keeps its own issues and its own monitor state.
 */
const BIT_ERROR_ENVIRONMENT = entry<string, true>({
  name: "BIT_ERROR_ENVIRONMENT",
  type: string,
  default: {
    compute: ({ released }) => (released ? "release" : "development"),
    shown: "release in a released build, development from source",
  },
  description:
    "The environment errors are reported under (only read while BIT_ERROR_DSN is set).",
  secret: false,
  bitOnly: true,
});

/**
 * The catalogue, keyed by the name the settings object uses.
 *
 * The order is the order `.env.example` and `turbo.json` list them in.
 */
export const CATALOGUE = {
  password: BIT_PASSWORD,
  serverUrl: BIT_SERVER_URL,
  // Before `huntRoot`: its default is under this one.
  configDir: BIT_CONFIG_DIR,
  huntRoot: HUNT_ROOT,
  workspaceRoot: WORKSPACE_ROOT,
  port: PORT,
  host: BIT_HOST,
  harness: HARNESS,
  harnessInstances: HARNESS_INSTANCES,
  reconcileOnStart: RECONCILE_ON_START,
  continuation: CONTINUATION,
  continueOnStart: CONTINUE_ON_START,
  plannerRoundBudget: PLANNER_ROUND_BUDGET,
  goalBriefingMaxChars: GOAL_BRIEFING_MAX_CHARS,
  roundHeartbeatMs: BIT_ROUND_HEARTBEAT_MS,
  windDownMs: GOAL_WIND_DOWN_MS,
  triageBudgetMs: TRIAGE_BUDGET_MS,
  reportVerdictHoldMs: REPORT_VERDICT_HOLD_MS,
  goalChatIdleMs: GOAL_CHAT_IDLE_MS,
  uploadMaxBytes: UPLOAD_MAX_BYTES,
  uploadMaxFiles: UPLOAD_MAX_FILES,
  uploadMaxImageBytes: UPLOAD_MAX_IMAGE_BYTES,
  uploadMaxTotalBytes: UPLOAD_MAX_TOTAL_BYTES,
  errorDsn: BIT_ERROR_DSN,
  errorEnvironment: BIT_ERROR_ENVIRONMENT,
} as const;

export type Catalogue = typeof CATALOGUE;
export type SettingKey = keyof Catalogue;

/** An entry's value: the type itself when it has a default, else possibly `undefined`. */
export type ValueOf<E> =
  E extends EnvEntry<infer T, infer D>
    ? D extends true
      ? T
      : T | undefined
    : never;

/** The loaded settings, one field per catalogue key. */
export type Settings<K extends SettingKey = SettingKey> = {
  readonly [P in K]: ValueOf<Catalogue[P]>;
};

/** Every entry, in catalogue order. */
export const ENTRIES: readonly EnvEntry<unknown>[] = Object.values(
  CATALOGUE,
) as readonly EnvEntry<unknown>[];

/** Every variable name bit reads, in catalogue order. */
export const ENV_NAMES: readonly string[] = ENTRIES.map((entry) => entry.name);

/**
 * The names a harness child must never be handed.
 *
 * `apps/server/src/harness/agentEnvironment.ts` scrubs exactly these from a Claude Code
 * CLI's and a Pi process's environment.
 */
export const BIT_ONLY_NAMES: readonly string[] = ENTRIES.filter(
  (entry) => entry.bitOnly,
).map((entry) => entry.name);

/** The names deleted from `process.env` once read. */
export const SECRET_NAMES: readonly string[] = ENTRIES.filter(
  (entry) => entry.secret,
).map((entry) => entry.name);

/** A literal default, or `undefined` for a computed one or none. */
export const literalDefault = <K extends SettingKey>(
  key: K,
): Exclude<Catalogue[K]["default"], ComputedDefault<unknown>> => {
  const value: unknown = CATALOGUE[key].default;
  if (isComputed(value)) {
    throw new Error(`${CATALOGUE[key].name}'s default is computed at load`);
  }
  return value as Exclude<Catalogue[K]["default"], ComputedDefault<unknown>>;
};

export const isComputed = (value: unknown): value is ComputedDefault<unknown> =>
  typeof value === "object" &&
  value !== null &&
  "compute" in value &&
  typeof (value as { compute: unknown }).compute === "function";
