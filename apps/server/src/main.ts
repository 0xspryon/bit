/**
 * The server process.
 *
 * It serves {@link ControlPlaneEndpoint} and nothing else. There used to be a second
 * HTTP composition here — a `Bun.serve` with a hand-written `fetch` that matched one
 * path and 404'd everything else — which meant the health route was served by different
 * code, with different method and content handling, from the two routes the spike
 * demos bring up. The health route is a route on the control plane now, so there is one
 * router, one port and one shutdown path in this process too.
 *
 * **Two tiers, from here down** (DECISIONS.md §3). `<BIT_CONFIG_DIR>/control.sqlite` holds
 * the settings and the target registry; each target's graph is `<HUNT_ROOT>/<id>/hunt.sqlite`.
 * Startup migrates the control database, then **iterates the registry** and migrates
 * every unarchived target's own file. A target whose file does not migrate is marked
 * unavailable and refused by name; its neighbours are served. The reasoning for that
 * policy, and its cost, are recorded on `persistence/fleet.ts`.
 *
 * **This process reads any target on demand.** It used to bind one target's store into
 * the layer graph at startup and serve that target only; what replaces that is
 * `persistence/targetStores.ts`, a resolver that opens `targets/<id>/hunt.sqlite` when
 * something asks for that id, shares one handle between everything holding it, and closes
 * it once nothing has used it for a minute. The browser's `GET /api/v1/targets/:targetId`
 * goes through it per request, which is what makes "open each of two targets in turn" a
 * thing this process can do without a restart.
 *
 * **The last pin is gone, and with it `TARGET_ID`.** `/api/v1/mcp` used to take one
 * target's store as a layer requirement, so this entrypoint resolved one id at startup and
 * every authenticated write in the process went there. The write boundary dispatches by
 * credential now (`mcp/tools.ts`): the route takes the resolver, and the tool handler
 * reaches a store with the `targetId` the presented credential carries — which is derived
 * from the credential and never from anything the model said. Three things went with it:
 * the `TARGET_ID` environment variable, the pinned store, and the startup registration of
 * that target.
 *
 * **Losing the auto-registration is the point, not a side effect.** This process used to
 * register `fixture-local` on first boot if it was not there, which meant a fresh
 * installation never had an empty registry — and the "first run, no targets" screen the
 * design brief specifies was unreachable against a real server. A fresh fleet now has no
 * targets until an operator creates one.
 *
 * **This process can start runs.** It drives the configured harness instances (Claude
 * Code over the Agent SDK, Pi over RPC, `harness/resolver.ts`), and `run/supervisor.ts` turns a request into a detached run: the request returns an attempt
 * id as soon as the prompt is accepted, and a fiber in this process's scope owns the rest.
 * A harness that will not start is **not** fatal — see `harness` below — because a server
 * that would not boot without one could not be used to look at what earlier runs recorded.
 *
 * **And it can open planner rounds.** `plan/planSupervisor.ts` is the second supervisor in
 * this process and is built beside the first, from the same resolver and the same
 * credential registry. Three things reach it: `POST /goals/:goalId/plan` from the browser,
 * and `wake_planner` and `steer_planner` from a goal agent's own session, which cross the
 * MCP boundary as the two functions `GoalPlanning` carries. A round is prompted with its
 * goal's objective plus the rendered briefing and is given six tools of its own, on its own
 * endpoint, in its own directory. The lifecycle is the half that was live first and is
 * unchanged: a round in flight is settled when this process stops, and a round a dead
 * process left `running` is reconciled at the next boot, which is what keeps a goal from
 * being blocked by a crash.
 *
 * **And it holds goal conversations.** `plan/goalConversation.ts` is the third thing in
 * this process that owns harness sessions — one per goal, with a credential that has no
 * clock expiry and a directory of its own — and the operator talks to it through the
 * browser. It is not a supervisor: there is no fiber watching a conversation, so what owns
 * a conversation's lifetime is a `Scope`, and this entrypoint's shutdown closes every one
 * it was holding.
 *
 * What this entrypoint owns, in one scope, released in reverse on every exit including
 * `SIGINT`:
 *
 * 1. The fleet: the control database, migrated, and the registry sweep across targets.
 * 2. The per-target store resolver, and through it the store the MCP route is pinned to,
 *    which brings its own schema up to date before anything can read it.
 * 3. The listener.
 * 4. **Startup reconciliation**, before any work is dispatched. Attempts left `running`
 *    by a previous process are reconciled against the harness, which revokes their
 *    write authority durably. It needs a harness to ask, and this process does not own
 *    one: with no harness configured every unsettled attempt reconciles to `uncertain`,
 *    which is the honest answer rather than a skipped step. `RECONCILE_ON_START=0` turns
 *    it off for an operator who wants to inspect the rows first.
 *
 * Reconciliation runs after the layer graph is built, so the listener is accepting
 * requests while it works. That is not a window worth closing here, and the reason is
 * worth stating rather than assuming: this process mints no credentials, so every MCP
 * request it can receive during that moment is a `401` regardless of what any attempt
 * row says. Ordering would matter in a process that also dispatched work.
 *
 * **The browser-facing API is served on the same listener**, declared once in
 * `@bit/contracts` and implemented in `http/browserApi.ts`. Its endpoints are guarded by
 * a browser session bearer resolved against `http/browserSessions.ts` — a registry that
 * is deliberately separate from the MCP credentials below, with no shared map and no
 * shared resolver, so neither kind of token can be mistaken for the other. The password
 * those sessions are opened with is generated on first boot, stored as a hash in
 * `control.sqlite`, and printed once by `prepareFleet`.
 *
 * The MCP route is served here with no credentials issued, which is correct and worth
 * being explicit about: credentials are minted per attempt by whatever dispatches work,
 * so until something does, every MCP request to this process is a `401`. An empty
 * credential registry is a closed door, not an open one.
 */
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SessionTasks } from "./agent/sessionTasks";
import { PlacementGuide } from "./mcp/placementGuide";
import {
  LAUNCH_SCAN_DELAY_MS,
  scanEveryTargetsAgents,
} from "./agent/agentSets";
import { API_PREFIX } from "@bit/contracts";
import { ALL_KEYS, CATALOGUE, ignoredSettings, settingsOrExit } from "@bit/env";
import {
  FINAL_EXIT_STATUS,
  FIRST_PASSWORD_FILE,
  PASSWORD_HANDOFF_FILE,
  RELEASE_VERSION,
  WEB_APP_DIRECTORY,
  sourceRunRefusal,
} from "./release";
import { Cause, Context, Effect, Exit, Latch, Layer, Logger } from "effect";

import { consoleLogger } from "./errors/consoleLogger";
import {
  initErrorReporting,
  releaseOf,
  reportingLogger,
  type ErrorReporter,
} from "./errors/reporting";

import { browserNetworkRoutes } from "./http/browserApi";
import { BrowserSessions, ensureServerPassword } from "./http/browserSessions";
import { ControlPlaneEndpoint } from "./http/controlPlane";
import { hostPort } from "./http/listening";
import { webAppRoutes } from "./http/webApp";
import { resolveRoot } from "./http/folders";
import {
  CLAUDE_CODE_DEFAULT_ROW,
  claudeCodeHarness,
  liveClaudeCodeModelLister,
} from "./harness/claudeCodeClient";
import {
  CLAUDE_CODE_DRIVER,
  PI_DRIVER,
  defaultInstanceIdForDriver,
  type InstanceId,
} from "./harness/identity";
import {
  HARNESS_INSTANCES_SETTING,
  readInstanceConfig,
  type ClaudeCodeInstanceConfig,
  type InstanceConfig,
  type PiInstanceConfig,
} from "./harness/instanceConfig";
import { learnedModelNamesFile } from "./harness/learnedModelNames";
import {
  claudeCodeContainment,
  piContainment,
  reapLeftovers,
} from "./harness/agentContainment";
import { piHarness } from "./harness/piClient";
import {
  ownedProcessDirectory,
  reapNeedsAttention,
  renderReapOutcome,
} from "./harness/ownedProcesses";
import {
  HarnessResolver,
  harnessResolverLayer,
  type HarnessCandidate,
} from "./harness/resolver";
import {
  claudeCodeScopePrefix,
  piScopePrefix,
  probeUserScopes,
  renderScopeReapOutcome,
  serverScopeId,
  type ScopeAvailability,
} from "./harness/userScopes";
import { ScopeImportProgress } from "./import/progress";
import { ScopeImporter } from "./import/scopeImporter";
import { McpCredentials } from "./mcp/credentials";
import { GoalBriefingCeiling, GoalPlanning } from "./mcp/goalTools";
import { PlannerHarnesses } from "./mcp/plannerTools";
import { GoalChatIdle, GoalConversations } from "./plan/goalConversation";
import { GoalCriticalActions } from "./plan/criticalActions";
import { YoloMode } from "./plan/yoloMode";
import { YoloRequests } from "./plan/yoloRequests";
import { PlanSupervisor } from "./plan/planSupervisor";
import { RoundOpener } from "./plan/roundOpener";
import { McpCallCounter } from "./mcp/server";
import {
  FleetStore,
  finalStartupFailure,
  fleetPaths,
  startupRefusal,
} from "./persistence/fleet";
import {
  listBackups,
  withRestoreAdvice,
  writeRunVersion,
} from "./persistence/backups";
import { ObservationStore } from "./persistence/store";
import { TargetStores } from "./persistence/targetStores";
import { harnessSelection, renderSelection, KNOWN_DRIVERS } from "./run/model";
import { RunNarrations } from "./run/narration";
import { RunSupervisor, WorkerEndpoints } from "./run/supervisor";
import { WindDownWindow } from "./run/windDownWindow";
import { WorkerActivity } from "./run/workerActivity";
import { BitSkills, makeBitSkills } from "./skills/skillStore";
import { triageLayer } from "./run/triage";
import { workerChecksLayer } from "./run/workerCheck";
import { Triage } from "./run/triageApi";
import { reportReviewLayer } from "./run/reportReview";
import { ReportReview } from "./run/reportReviewApi";
import {
  AttemptEnds,
  TriageCuts,
  AttemptSettlements,
  LoopSignals,
  ConstraintNotices,
  FactNotices,
  PermissionNotices,
  WorkerSteering,
  WorkerStopping,
} from "./run/steering";
import { GoalLoop } from "./plan/goalLoop";
import {
  goalLoopMonitorLayer,
  goalLoopMonitorNoop,
} from "./errors/goalLoopMonitor";
import { GoalWindDowns } from "./plan/goalWindDown";
import { HarnessSessionStatus } from "./recovery/harnessStatus";
import {
  CONTINUATION_SETTING,
  continuationAllowed,
  continuationSettingFor,
  readTranscriptSummary,
} from "./recovery/continuation";
import {
  dispatchContinuations,
  enqueueContinuations,
  renderContinuationDecided,
  renderContinuationDispatched,
} from "./recovery/continuationDispatcher";
import { continuationDelivery } from "./recovery/continuationDelivery";
import {
  reconcileRunningRounds,
  reconcileUnsettledAttempts,
  releaseOrphanedClaims,
  renderReleasedClaim,
  renderReconciliation,
  renderRoundReconciliation,
  type Reconciliation,
} from "./recovery/reconcile";

/**
 * This process's settings, from the environment, **before anything else in this file**.
 *
 * Every variable bit reads is an entry in `@bit/env`'s catalogue, with its type, its
 * default and the reasons for both; this is the one place the server reads them, and no
 * other server module reads `process.env` for one of bit's own settings
 * (`mainEnvironment.test.ts` holds that). An unset variable takes its default. **A
 * malformed one stops startup here**, with a sentence naming the variable, the value and
 * what was expected — before a database is opened or a child is spawned.
 *
 * First, too, because loading **deletes `BIT_PASSWORD` from `process.env`**, and it has to
 * be gone before anything can spawn a child: a child inherits what is in `process.env` at
 * the moment it is spawned. The reasoning is on the catalogue's `BIT_PASSWORD` entry; the
 * short version is that the child here is an agent running model-chosen shell commands,
 * and `env` is a command. Deliberately not inside an effect, for the same reason.
 */
const SETTINGS = settingsOrExit(ALL_KEYS, {
  released: RELEASE_VERSION !== undefined,
});

/**
 * Error reporting (release design §6), started **right after the settings** and before
 * anything else: an uncaught exception from here on reaches the operator's Rustrak. With
 * `BIT_ERROR_DSN` unset this is `undefined`, no SDK is started and nothing is ever sent.
 * The DSN itself is already gone from `process.env` (a catalogue secret), so no agent this
 * process spawns can read where errors go. The SDK is loaded only with a DSN (er fix 1, L3).
 */
const ERROR_REPORTER: ErrorReporter | undefined = await initErrorReporting({
  dsn: SETTINGS.errorDsn,
  release: releaseOf(RELEASE_VERSION),
  environment: SETTINGS.errorEnvironment,
});

/**
 * Every logger this process writes through, as **one** layer: the console's, and the error
 * reporter's when reporting is on. One layer on purpose — two `Logger.layer`s built side
 * by side each set the whole logger set, and the second would drop the first's. The
 * listener carries the same set into its own runtime (`http/controlPlane.ts`).
 */
const LOGGERS = Logger.layer(
  ERROR_REPORTER === undefined
    ? [consoleLogger]
    : [consoleLogger, reportingLogger(ERROR_REPORTER)],
);

/**
 * What is still queued for Rustrak goes out before the process ends, for **at most two
 * seconds** (release design §6): a Rustrak behind a VPN that is down must not hold a stop.
 */
const closeErrorReporting = async (): Promise<void> => {
  await ERROR_REPORTER?.close(2_000);
};

/** A boot that failed, reported before the process exits with its sentence. */
const reportFailedBoot = (sentence: string, cause: Cause.Cause<unknown>) => {
  ERROR_REPORTER?.captureLog({
    level: "fatal",
    message: sentence,
    cause,
    annotations: { phase: "startup" },
    fields: {},
    spans: {},
  });
};

/**
 * Opened when this process is asked to stop. Armed **at module scope**, before any of the
 * slow work starts.
 *
 * The registration used to sit at the end of {@link program}, after the migrations, the
 * harness resolution and the startup reconciliation — so for that whole window there was
 * no handler of ours and a signal was answered by the platform's default, which
 * terminates the process without running a single finalizer in this file. Measured, that
 * is survivable today: a `SIGINT` during boot leaves no harness child behind, because
 * the child dies with the process that spawned it. What it is not is *this file's*
 * shutdown path. Arming here means one mechanism answers a stop at every moment of the
 * process's life — the scope unwinds, the listener closes, the harness child is killed by
 * the finalizer that owns it — rather than two, one of which bypasses all of that and
 * happens to get away with it.
 *
 * **A latch rather than a callback, because a latch remembers.** A signal that arrives
 * while the layer graph is still building opens it, and the `await` at the end of
 * {@link program} then returns at once instead of waiting for a second signal the
 * operator has no reason to think is needed. A one-shot `process.once` handler had
 * nowhere to hold that fact.
 *
 * `makeUnsafe` and `openUnsafe` are the synchronous pair, which is what lets this live
 * outside an effect: a signal handler runs on the platform's stack rather than in a
 * fiber, so opening the latch has to be something a plain function can do.
 *
 * **Listeners do not pile up across a watch restart**, which is worth stating because
 * `bun --watch` reuses the pid — `reapOrphanedHarnesses` below exists because of that, so
 * the assumption is not free here. Measured: a restarted context reads
 * `process.listenerCount("SIGINT") === 0` before it registers, so Bun drops them with the
 * old context and every boot starts from none.
 */
const shutdownRequested = Latch.makeUnsafe(false);
const requestShutdown = () => {
  shutdownRequested.openUnsafe();
};
process.on("SIGINT", requestShutdown);
process.on("SIGTERM", requestShutdown);

/**
 * This installation's own folder (`BIT_CONFIG_DIR`): the control database, bit's skills, the
 * records of the processes it owns, its backups. From source it must be set; only a
 * released build falls back to `~/.bit` (the catalogue entry says why).
 */
const CONFIG_DIR = SETTINGS.configDir;

/**
 * From source, a config folder an installed bit owns is refused before anything opens it
 * (release review L8; the sentence and the reason are on `sourceRunRefusal`).
 */
const releaseFolder = sourceRunRefusal(CONFIG_DIR);
if (releaseFolder !== undefined) {
  console.error(`bit did not start: ${releaseFolder}`);
  process.exit(1);
}

/**
 * Where the target folders live (`HUNT_ROOT`), one per target. Default
 * `<BIT_CONFIG_DIR>/targets`; reasons on the catalogue entry.
 */
const HUNT_ROOT = SETTINGS.huntRoot;
const PORT = SETTINGS.port;
/**
 * Where the listener is bound (`BIT_HOST`, round "lan"): unset, loopback only. Exposed, a
 * peer on the network still reaches only the web app, the browser API and health.
 */
const HOST = SETTINGS.host;

/**
 * The ceiling on how many intents one planner round may add, from `PLANNER_ROUND_BUDGET`:
 * a round's own limit is its goal's "Intents per round", capped at this. The limit a round
 * was opened under is written onto its row, so it is a fact about that round; `create_exploration_intent`
 * enforces it. The default and the reasons are on the catalogue entry.
 */
const PLANNER_ROUND_BUDGET = SETTINGS.plannerRoundBudget;

/**
 * The ceiling on a rendered goal briefing, in characters, from `GOAL_BRIEFING_MAX_CHARS`.
 * Above it a briefing is refused naming both figures, never shortened. The default and the
 * reasons are on the catalogue entry.
 */
const GOAL_BRIEFING_MAX_CHARS = SETTINGS.goalBriefingMaxChars;

/*
 * The upload caps (A6 F9), each from its variable or its default in the catalogue.
 * Enforced on the server and **nowhere else** — the browser is not told these figures, so
 * there is no second copy to drift. What each one bounds, and why, is on its entry.
 */
const UPLOAD_MAX_BYTES = SETTINGS.uploadMaxBytes;
const UPLOAD_MAX_IMAGE_BYTES = SETTINGS.uploadMaxImageBytes;
const UPLOAD_MAX_FILES = SETTINGS.uploadMaxFiles;
const UPLOAD_MAX_TOTAL_BYTES = SETTINGS.uploadMaxTotalBytes;

/**
 * The configured server password, already **removed from this process's environment** by
 * the load above (see {@link SETTINGS}).
 */
const CONFIGURED_PASSWORD = SETTINGS.password;

/**
 * The only directory the browser's folder picker may look inside.
 *
 * Configuration, and the perimeter of Day 3's boundary: "the folder picker runs
 * server-side. The browser never reads the filesystem." A browser can narrow its view of
 * this root by browsing into it, and can never widen it — every refusal is recorded on
 * `http/folders.ts`. `realpath`'d once here so that a root which is itself a symlink (a
 * bind-mounted home, `/tmp` on some systems) does not make every path inside it look like
 * a link out of the root.
 *
 * The default is the operator's home directory, because that is where the folders a local
 * single-operator tool is pointed at actually live. It is not the fleet root: the fleet
 * root holds what we recorded, and the picker is for choosing what to record *about*.
 */
const WORKSPACE_ROOT = resolveRoot(SETTINGS.workspaceRoot);

/**
 * The fleet, which in a release backs every database up before it migrates any (release
 * design §4): `backups.ts`. A source run takes none — its data is a developer's.
 */
const fleet = FleetStore.layer(
  { configDir: CONFIG_DIR, huntRoot: HUNT_ROOT },
  {
    upgradeBackup:
      RELEASE_VERSION === undefined
        ? undefined
        : { toVersion: RELEASE_VERSION },
  },
);

/**
 * The newest backup of this installation as a sentence's tail, or `""` when there is none.
 * A release names it beside every database that did not open, so the way back is on the
 * same line as the problem (`bit restore <folder>`).
 */
const newestBackup = () =>
  Effect.runSync(
    listBackups(CONFIG_DIR).pipe(
      Effect.map((all) => all[0]),
      Effect.orElseSucceed(() => undefined),
    ),
  );
const newestBackupHint = (): string => {
  const newest = newestBackup();
  return newest === undefined
    ? ""
    : ` The newest backup is ${newest.directory} (taken by ${newest.manifest.version} before ${newest.manifest.fromVersion} → ${newest.manifest.toVersion}); \`bit restore ${newest.directory}\` puts it back.`;
};

/**
 * Where this installation records the OS processes it owns.
 *
 * Derived from {@link CONFIG_DIR} rather than fixed, which is the whole of the scoping
 * property: two servers on two config folders record into two directories, so neither
 * installation's startup sweep can see — let alone kill — the other's children.
 */
const OWNED_PROCESSES = ownedProcessDirectory(CONFIG_DIR);

/**
 * Every Pi scope this installation starts is named `bit-pi-<id>-…`, and every Claude Code
 * scope `bit-cc-<id>-…`, `<id>` a hash of the fleet root (`harness/userScopes.ts`): the
 * reaper below stops only these, never another bit server's on this machine.
 */
const SERVER_SCOPE_ID = serverScopeId(CONFIG_DIR);
const PI_SCOPES = piScopePrefix(SERVER_SCOPE_ID);
const CLAUDE_CODE_SCOPES = claudeCodeScopePrefix(SERVER_SCOPE_ID);

/**
 * Ends harness processes a previous run of this process left behind: the Pi processes and
 * Claude Code CLIs it recorded, and the systemd scopes their sessions ran in.
 *
 * It exists because of one measured fact: `bun --watch` restarts us *in place*, reusing
 * the pid, and tears the old JavaScript context down in the same tick as the `SIGTERM` it
 * sends itself. The handler's synchronous body runs and then nothing asynchronous ever
 * does — no timer, no microtask — so the scope finalizer that owns a harness child never
 * gets a turn, and an edit under `apps/server/src` could leave a live child behind. The
 * reasoning, the measurement and the identity check that keeps this from being worse than
 * the leak are on `harness/ownedProcesses.ts`.
 *
 * **Before anything of ours is spawned**, because the record is scoped to the installation
 * rather than to a process: a sweep running after the harness layer was built would find
 * our own live child and have no way to tell it from an orphan.
 *
 * Quiet when there is nothing to do, and never fatal. A boot that cannot tidy up is
 * untidy; a boot that refuses because it could not tidy up is unusable.
 */
const reapOrphanedHarnesses = Effect.gen(function* () {
  // Scopes first, all at once, then the records (`harness/agentContainment.ts`). The
  // scopes are looked for whether or not the driver is configured now: an instance removed
  // from the file after a crash still left its scopes behind.
  const reaped = yield* reapLeftovers({
    serverId: SERVER_SCOPE_ID,
    recordDirectory: OWNED_PROCESSES,
  });
  for (const { name, outcomes } of reaped.scopes) {
    if (outcomes.length === 0) continue;
    console.log(
      `${name} scopes: ${String(outcomes.length)} left by a previous run of this process`,
    );
    for (const outcome of outcomes) {
      const line = `  ${renderScopeReapOutcome(outcome)}`;
      if (outcome.state === "survived") console.error(line);
      else console.log(line);
    }
  }
  if (reaped.records.length > 0) {
    console.log(
      `harness processes: ${String(reaped.records.length)} record(s) left by a previous run of this process`,
    );
    for (const outcome of reaped.records) {
      const line = `  ${renderReapOutcome(outcome)}`;
      if (reapNeedsAttention(outcome)) console.error(line);
      else console.log(line);
    }
  }
});

/**
 * Whether agent sessions get a systemd user scope each, probed once, after the reap and
 * before any harness layer is built (`piCandidate` and `claudeCodeCandidate` read it as
 * their layers are built, which the boot's order puts after this). One probe for every
 * driver; each names its scopes with its own prefix (`harness/agentContainment.ts`).
 */
let agentContainment: ScopeAvailability = {
  _tag: "unavailable",
  reason: "the startup check did not run",
};

const checkAgentContainment = Effect.gen(function* () {
  agentContainment = yield* probeUserScopes(PI_SCOPES);
  console.log(
    agentContainment._tag === "available"
      ? `agent containment: one systemd user scope per session (${PI_SCOPES}*.scope, ${CLAUDE_CODE_SCOPES}*.scope), ended with the session or with this server`
      : `agent containment: none — ${agentContainment.reason}; a job an agent leaves running in the background can outlive its session, and after this server is killed outright a Claude Code CLI runs on until the next start ends it`,
  );
});

/**
 * Brings the fleet up to date.
 *
 * It no longer registers anything. This used to create `TARGET_ID` if the registry did not
 * hold it, which made a first boot against an empty fleet produce a target nobody asked
 * for — and made the designed "first run, no targets" screen unreachable against a real
 * server. Targets are created by an operator through `POST /api/v1/targets`, which is the
 * only path that asks which folder the engagement is about.
 *
 * What is left is the sweep, and its partial-failure policy: a target whose file does not
 * migrate is marked unavailable and refused by name while its neighbours are served. The
 * reasoning and its cost are recorded on `persistence/fleet.ts`.
 */
const prepareFleet = Effect.gen(function* () {
  const store = yield* FleetStore;

  // The server password, before anything is served. `BIT_PASSWORD`, when set, becomes the
  // stored password (release design §3): its argon2id hash replaces whatever
  // `control.sqlite` holds, and later boots without it keep it. Unset with nothing stored,
  // one is generated, stored as a hash and shown exactly once — nothing keeps the
  // plaintext. Why the variable is read and deleted before anything spawns a child is on
  // the catalogue's `BIT_PASSWORD` entry (`@bit/env`).
  // `bit start`'s hand-off file goes only once the hash is stored, so a start that fails
  // before this point leaves it for the next one (release review L2).
  const password = yield* ensureServerPassword(CONFIGURED_PASSWORD, {
    handedOff: join(CONFIG_DIR, PASSWORD_HANDOFF_FILE),
  });
  if (CONFIGURED_PASSWORD !== undefined) {
    // A changed password ends every browser session (round "lan"); one that is already
    // the stored password — BIT_PASSWORD kept in bit.env — ends none.
    console.log(
      password.changed
        ? `server password: set from ${CATALOGUE.password.name} and stored; every browser was signed out; later starts without it keep it`
        : `server password: ${CATALOGUE.password.name} is already the stored password; browsers stay signed in`,
    );
  }
  if (password.generated !== undefined && RELEASE_VERSION !== undefined) {
    // A release runs as a service whose output is the journal, so the password goes to a
    // 0600 file instead, which `bit start` prints once and deletes (release design §3).
    const file = join(CONFIG_DIR, FIRST_PASSWORD_FILE);
    yield* Effect.sync(() => {
      writeFileSync(file, `${password.generated ?? ""}\n`, {
        mode: 0o600,
        flag: "w",
      });
      // `mode` applies only when the file is created; a leftover file keeps its own.
      chmodSync(file, 0o600);
    });
    console.log(`server password: generated, written to ${file}`);
  } else if (password.generated !== undefined) {
    console.log("");
    console.log(
      "  a server password has been generated for this installation:",
    );
    console.log("");
    console.log(`      ${password.generated}`);
    console.log("");
    console.log(
      "  it is printed once and is not recoverable. the browser app asks for it on connect.",
    );
    console.log("");
  }

  const swept = yield* store.migrateFleet();
  console.log(`fleet: ${String(swept.length)} target(s) in ${HUNT_ROOT}`);
  if (swept.length === 0) {
    console.log(
      "  no targets are registered yet; the browser app's New target dialog is how the first one is created",
    );
  }
  for (const outcome of swept) {
    console.log(
      `  ${outcome.targetId}: ${outcome.state}` +
        ` (schema ${outcome.appliedThrough ?? "unknown"}) — ${outcome.detail}`,
    );
  }
  const unavailable = swept.filter((outcome) => outcome.state !== "ready");
  if (unavailable.length > 0) {
    // Loud, and not fatal. The policy and its cost are recorded on `fleet.ts`: one
    // unreadable file must not stop work on an unrelated engagement, and the targets it
    // does affect are refused by name rather than served as empty graphs. Not "until a
    // forward migration fixes them": a file another build wrote, or one damaged by hand,
    // is fixed by no migration (P1 review, L3). Each one's line above says why.
    console.error(
      `fleet: ${String(unavailable.length)} target(s) unavailable, each for the reason on its line above, and refused by name until that is fixed: ${unavailable
        .map((outcome) => outcome.targetId)
        .join(
          ", ",
        )}.${RELEASE_VERSION === undefined ? "" : newestBackupHint()}`,
    );
  }
  // The version that ran here, for the next start's backup (`backups.ts`): written only
  // after the fleet migrated, so a start that failed leaves the previous one in place.
  if (RELEASE_VERSION !== undefined) {
    yield* writeRunVersion(CONFIG_DIR, RELEASE_VERSION).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          console.error(`fleet: ${error.reason}`);
        }),
      ),
    );
  }
});

/** Where bit's skills live: one copy for the fleet (`FleetPaths.skillsDirectory`). */
const SKILLS_DIRECTORY = fleetPaths({
  configDir: CONFIG_DIR,
  huntRoot: HUNT_ROOT,
}).skillsDirectory;

/**
 * bit's skills written out before anything is served (thin briefing D6), so the folder an
 * operator looks in is right from boot. Every session start checks it again
 * (`BitSkills.forRole`), which is what restores it after an agent changed it. Not fatal:
 * skills are guidance, and sessions start without them.
 */
const prepareSkills = Effect.gen(function* () {
  const skills = yield* makeBitSkills({ directory: SKILLS_DIRECTORY });
  yield* skills.ensure.pipe(
    Effect.tap((installed) =>
      Effect.sync(() => {
        console.log(
          `skills: ${String(installed.length)} in ${SKILLS_DIRECTORY}${installed.length === 0 ? "" : ` (${installed.map((skill) => skill.name).join(", ")})`}`,
        );
      }),
    ),
    Effect.catchTag("SkillsUnavailable", (failure) =>
      Effect.logWarning(
        "bit's skills could not be written; sessions start without them",
        { detail: failure.message },
      ),
    ),
  );
});

/**
 * The one per-target store resolver in this process.
 *
 * One instance, because it caches open database handles: a second resolver would be a
 * second set of connections to the same files, and a SQLite file has one write lock to
 * share. Everything that needs a target's store — the browser API per request, the MCP
 * route for the length of the process — takes it from here.
 */
const targetStores = TargetStores.layer.pipe(Layer.provide(fleet));

/**
 * The MCP credential registry, as one layer shared by everything that needs it.
 *
 * It was built inline where the listener was composed, which was fine while the listener
 * was the only thing that touched it. The supervisor mints credentials now and the
 * reconciler revokes them, so a second `McpCredentials.layer` anywhere in this graph would
 * be a second in-memory map — and a token minted in one would be unknown to the other,
 * which is a `401` that no amount of reading the code would explain.
 */
const credentials = McpCredentials.layer;

/**
 * The MCP endpoint's request tally, as one layer shared by everything that reads it.
 *
 * Here for exactly {@link credentials}'s reason, and the consequence of getting it wrong is
 * quieter. The MCP auth middleware increments it per caller scope; `PlanSupervisor` reads
 * it at settlement to say whether a round's session ever reached its own tool surface. Two
 * instances would not fail — the middleware would count into one map and the supervisor
 * would read zero out of the other, and every round would be reported as never having had
 * its tools. One reference, provided to both graphs, is what makes the number mean
 * something.
 */
const callCounter = McpCallCounter.layer;

/**
 * Where a worker calls back into, answered once the listener exists.
 *
 * The cycle this breaks is recorded on {@link WorkerEndpoints}: the browser API needs the
 * supervisor, the supervisor needs these URLs — the MCP endpoints for the credential it
 * hands the harness — and they belong to the listener the browser API is merged onto. `publish` is called
 * in `program` below, before anything else, so the gap between the listener accepting
 * requests and workers being able to be told where to call back is as small as this
 * process can make it.
 */
const workerEndpoints = WorkerEndpoints.pending();

/**
 * Which agent harness this process drives, from `HARNESS`.
 *
 * Read once, here, and reported in the startup log, because a server that silently drove a
 * different agent than the operator named would be writing provenance nobody could trust.
 * The mapping — including why an unset variable now means *every* driver this build has,
 * and why a typo is still not a fallback — is on `run/model.ts`.
 */
const SELECTED_HARNESS = harnessSelection(SETTINGS.harness);

/**
 * The instances an operator configured in a file, from `HARNESS_INSTANCES`, or `undefined`
 * when the variable is unset and `HARNESS` decides as it always has.
 *
 * Read once, here, beside `HARNESS`. A file that is not usable stops the server with one
 * sentence naming the field (`harness/instanceConfig.ts`): an instance silently dropped or
 * run on the operator's default login because of a typo would write provenance nobody
 * could trust, which is the reason `HARNESS`'s typos are reported too.
 */
const INSTANCE_CONFIG = ((): readonly InstanceConfig[] | undefined => {
  const result = readInstanceConfig(SETTINGS.harnessInstances);
  if (result === undefined) return undefined;
  if (result._tag === "invalid") {
    console.error(result.sentence);
    process.exit(1);
  }
  return result.instances;
})();

/**
 * One Claude Code instance, over the Claude Agent SDK.
 *
 * **No long-lived process of ours, and no `cwd` here.** A CLI is spawned per session (by
 * the harness, in a scope of its own when {@link agentContainment} allows), and the
 * directory is a per-session argument, so this layer has no long-lived process to set up. The stock instance reads the user's own Claude Code login; a configured one reads
 * the login or provider settings in its own config folder, which bit passes as a path and
 * never opens.
 *
 * Any number per process: each is its own layer, so the resolver builds each once.
 */
const claudeCodeCandidate = (
  config: Omit<ClaudeCodeInstanceConfig, "driver" | "id"> & {
    readonly instanceId: InstanceId;
  } = {
    instanceId: defaultInstanceIdForDriver(CLAUDE_CODE_DRIVER),
    displayName: "Claude Code",
    configDir: undefined,
    provider: undefined,
    models: undefined,
    defaultModel: undefined,
    maxRetries: undefined,
    memoryMax: undefined,
  },
): HarnessCandidate => {
  const defaultModel =
    config.defaultModel ?? config.models?.[0]?.id ?? CLAUDE_CODE_DEFAULT_ROW;
  return {
    driver: CLAUDE_CODE_DRIVER,
    displayName: config.displayName,
    layer: Layer.suspend(() =>
      claudeCodeHarness({
        instanceId: config.instanceId,
        displayName: config.displayName,
        defaultModel,
        ...(config.configDir === undefined
          ? {}
          : { configDir: config.configDir }),
        ...(config.provider === undefined ? {} : { provider: config.provider }),
        ...(config.models === undefined ? {} : { models: config.models }),
        ...(config.maxRetries === undefined
          ? {}
          : { maxRetries: config.maxRetries }),
        learnedModelNamesFile: learnedModelNamesFile(
          CONFIG_DIR,
          config.instanceId,
        ),
        // The only place the real CLI is asked for its models (fun fix 1, H1).
        modelLister: liveClaudeCodeModelLister,
        // Contained like Pi's (bug-forge B fix 2): a scope per CLI, ended with this
        // server, and a record the next boot ends it by.
        ...claudeCodeContainment({
          serverId: SERVER_SCOPE_ID,
          availability: agentContainment,
          recordDirectory: OWNED_PROCESSES,
          memoryMax: config.memoryMax,
        }),
      }),
    ),
    setup:
      config.configDir === undefined
        ? "Install or upgrade `@anthropic-ai/claude-agent-sdk` in this server, and log in with `claude` once so it has a session to read."
        : `Install or upgrade \`@anthropic-ai/claude-agent-sdk\` in this server, and make sure ${config.configDir} holds this instance's login or provider settings (run \`CLAUDE_CONFIG_DIR=${config.configDir} claude\` once).`,
    placeholder: {
      instanceId: config.instanceId,
      driver: CLAUDE_CODE_DRIVER,
      displayName: config.displayName,
      version: "unknown",
      installed: false,
      auth: "unknown",
      defaultModel,
      models: [{ id: defaultModel }],
    },
  };
};

/**
 * One Pi instance: a `pi --mode rpc` per session, started by this process.
 *
 * **Only from the instance file**, never from `HARNESS`: an unset `HARNESS` means every
 * driver this build has, and starting Pi's catalogue read on every default boot would add a
 * harness nobody configured. Its sessions are stored where Pi keeps them — the instance's
 * agent folder's `sessions/--<cwd>--/` (`harness/piSessionFiles.ts`) — so `pi --resume`
 * lists them and the operator deletes them with Pi's own tools; retention is Pi's. The
 * folder this server used before (`harness/pi-sessions/<id>` under the fleet root) is no
 * longer read: a conversation recorded there replays as gone.
 */
const piCandidate = (config: PiInstanceConfig): HarnessCandidate => {
  const defaultModel = config.defaultModel ?? config.models?.[0]?.id;
  return {
    driver: PI_DRIVER,
    displayName: config.displayName,
    layer: Layer.suspend(() =>
      piHarness({
        instanceId: config.id,
        displayName: config.displayName,
        ...piContainment({
          serverId: SERVER_SCOPE_ID,
          availability: agentContainment,
          recordDirectory: OWNED_PROCESSES,
          memoryMax: config.memoryMax,
        }),
        ...(config.binary === undefined ? {} : { binary: config.binary }),
        ...(config.agentDir === undefined ? {} : { agentDir: config.agentDir }),
        ...(config.models === undefined ? {} : { models: config.models }),
        ...(defaultModel === undefined ? {} : { defaultModel }),
      }),
    ),
    setup:
      config.agentDir === undefined
        ? "Install pi-coding-agent so `pi` is on this server's PATH (or name it in the instance's `binary`), and log into a provider once with `pi` and `/login`, or add one to ~/.pi/agent/models.json."
        : `Install pi-coding-agent so \`pi\` is on this server's PATH (or name it in the instance's \`binary\`), and make sure ${config.agentDir} holds a provider login (auth.json) or a models.json (run \`PI_CODING_AGENT_DIR=${config.agentDir} pi\` once).`,
    placeholder: {
      instanceId: config.id,
      driver: PI_DRIVER,
      displayName: config.displayName,
      version: "unknown",
      installed: false,
      auth: "unknown",
      defaultModel: defaultModel ?? "unknown",
      models: (config.models ?? [{ id: defaultModel ?? "unknown" }]).map(
        (model) => ({
          id: model.id,
          ...("label" in model && model.label !== undefined
            ? { label: model.label }
            : {}),
        }),
      ),
    },
  };
};

/**
 * Everything this build can be asked to drive, as resolver candidates.
 *
 * **This is the only place in the process where a driver is named.** The resolver takes
 * the list, brings each one up, and nothing downstream can enumerate them: the supervisor
 * asks it for one harness per run and the recovery adapter asks it for one per attempt.
 *
 * `placeholder` is the row an operator reads when the candidate does not build — a harness
 * that failed never got far enough to report its own `HarnessInstance`, and it still has to
 * be visible with a reason rather than silently missing. `setup` is what to do about it,
 * and it lives here because only this module knows which binary or which package a
 * candidate came from.
 *
 * Without `HARNESS_INSTANCES`, these are the stock instances, one per driver, as `HARNESS`
 * selects them. With it, the file's entries in its order.
 */
const CANDIDATES: readonly HarnessCandidate[] = [claudeCodeCandidate()];

const candidateOf = (config: InstanceConfig): HarnessCandidate =>
  config.driver === "claude-code"
    ? claudeCodeCandidate({ ...config, instanceId: config.id })
    : piCandidate(config);

/** The candidates the file, or else `HARNESS`, asked for, in the order it asked for them. */
const configured: readonly HarnessCandidate[] =
  INSTANCE_CONFIG !== undefined
    ? INSTANCE_CONFIG.map(candidateOf)
    : SELECTED_HARNESS.drivers.flatMap((driver) => {
        const candidate = CANDIDATES.find((entry) => entry.driver === driver);
        return candidate === undefined ? [] : [candidate];
      });

/**
 * What this process can do without a harness: serve, sweep, reconcile, and refuse to run.
 *
 * `RunSupervisor.unavailable` refuses every start with `no_harness` and a sentence naming
 * the fix. `HarnessSessionStatus.fromAnswers({})` answers `missing` for every session id,
 * which is exactly what a process with no harness knows — and `missing` maps to
 * `uncertain`, never to `failed`. A server that guessed would be worse than one that
 * admits it cannot tell.
 */
const withoutHarness = Layer.mergeAll(
  RunSupervisor.unavailable,
  // The same arrangement one supervisor along: a process with no harness still sweeps
  // rounds left behind by one that had, and refuses every new round by name.
  PlanSupervisor.unavailable,
  // And one along again: a goal conversation needs a harness to be *had*, and a goal's
  // previous conversation can still be reported as absent or as forgotten without one,
  // which is why this variant reads the store rather than refusing both operations.
  GoalConversations.unavailable.pipe(Layer.provide(targetStores)),
  // No harness, so no worker runs and no critical action can be asked (slice 6a). It still
  // sweeps what a process with one left pending, so it reads the store.
  GoalCriticalActions.unavailable.pipe(Layer.provide(targetStores)),
  HarnessSessionStatus.fromAnswers({}),
  // And once more: a process with no harness still creates targets, and a target created
  // with program links still has to be told why nothing read them. `start` refuses with a
  // sentence rather than pretending an import happened, which is what lets `createTarget`
  // have one code path either way (D15: a failed import is not a failed creation).
  // `replay` still answers on this variant, with no resolver: an import nobody ever said
  // anything in reads as absent rather than as a conversation something has forgotten.
  ScopeImporter.unavailable,
  // The registry the real importer would have written into. Empty, so the panel's read is
  // the same `ScopeImportNotFound` a forgotten import gets — which is the true answer on a
  // server that starts no imports.
  ScopeImportProgress.none,
  // Nothing runs, so nothing is watched; present so the shape matches the graph above.
  WorkerActivity.layer,
  // An empty resolver rather than no resolver, so the shape of this graph does not depend
  // on whether a harness was configured: the browser's picker asks the same service either
  // way and gets an empty list, which is the true answer.
  HarnessResolver.empty,
  // Same reasoning one service along: the live transcript subscribes to this bus whether or
  // not anything can publish to it, and a graph whose *shape* changed with `HARNESS` would
  // make a watcher on a harness-less server a compile-time special case rather than a
  // stream that is simply quiet.
  RunNarrations.layer,
  // No session runs, so no task is held (goal port slice F).
  SessionTasks.none,
  // No worker records; present so the endpoint's shape is the same (placement guide round).
  PlacementGuide.layer,
  // Nothing runs, so nothing publishes; present so the goal loop's shape is the same.
  LoopSignals.layer,
  // No worker runs, so no end is committed; present so the endpoint's shape is the same.
  AttemptEnds.layer,
  // No triager can run (findings loop F4); present so the endpoint's shape is the same.
  Triage.unavailable,
  // Nor a report's check (findings loop F6b-1).
  ReportReview.unavailable,
);

/**
 * The resolver, the supervisor and the recovery adapter.
 *
 * **A harness that will not start is not fatal — now per instance rather than per
 * process.** `pi` may be missing, the wrong version or unauthenticated, and the
 * Claude Agent SDK may not start; on any of those this process still has a job: serving the browser the evidence earlier runs
 * recorded, sweeping the fleet, and reconciling attempts a previous process left unsettled.
 * Refusing to boot would make a missing agent into an inability to read what the agent
 * already found.
 *
 * What is new is that one failing candidate no longer takes the other down with it, and no
 * longer leaves the server looking harness-less. `harness/resolver.ts` builds each
 * candidate, keeps the ones that worked, and keeps the rest **visible in the picker with
 * the reason they gave** — which is the only way a two-instance installation is usable on a
 * machine that has one of the two installed. That module also owns the rule about defects:
 * a typed `HarnessProcessError` becomes a reason, and a defect still takes the process
 * down, because it is a bug in our spawn path rather than something an operator can fix.
 *
 * `RunSupervisor.unavailable` is still here for the one case it is right for: `HARNESS=0`,
 * or a `HARNESS` naming only drivers this build does not have. Those are *no instances*
 * rather than unusable ones, and `no_harness` with "name one in HARNESS" is the honest
 * refusal. A server with configured-but-broken instances builds the real supervisor
 * instead, so each start is refused `harness_not_ready` naming the instance and what it
 * said — which is more use than "this server has no agent harness".
 *
 * **Nothing below this line knows which harness it got**, and that is still the point.
 * `RunSupervisor.layer` and `HarnessSessionStatus.layer` require `HarnessResolver`, the
 * candidate list above is the only place a driver is named, and neither the supervisor nor
 * recovery can reach an implementation to branch on it: the supervisor is handed one
 * `AgentHarness` per run and the recovery adapter one per attempt.
 */
/**
 * The goal agents' critical actions (slice 6a), as one layer value: the plan supervisor and
 * the shared graph both take it, and a layer is memoised by reference, so there is exactly
 * one instance — one set of permits, one subscriber to settled attempts.
 */
/**
 * The run supervisor under the operator's wind-down window (`GOAL_WIND_DOWN_MS`): the clock
 * it runs for an attempt it winds down for its compactions (findings loop PC) is the one a
 * goal's wind-down runs. One layer value, because a layer is memoised by reference.
 */
const runSupervisorLayer = RunSupervisor.layer.pipe(
  // The worker evaluator (round workerfb1), which a chain's step asks.
  Layer.provide(workerChecksLayer()),
  Layer.provide(Layer.succeed(WindDownWindow, SETTINGS.windDownMs)),
);

/** The goal chats under the configured idle time. One value, memoised by reference. */
const goalConversationsLayer = GoalConversations.layer.pipe(
  Layer.provide(Layer.succeed(GoalChatIdle, SETTINGS.goalChatIdleMs)),
);

const goalCriticalActionsLayer = GoalCriticalActions.layer.pipe(
  Layer.provide(goalConversationsLayer),
  Layer.provide(runSupervisorLayer),
);

const agent =
  configured.length === 0
    ? Layer.effectDiscard(
        SELECTED_HARNESS.off
          ? Effect.logInfo(
              "no agent harness (HARNESS=0): this server will serve and reconcile but will refuse to start runs",
            )
          : Effect.logError(
              "HARNESS names no harness this build has, so this server will serve and reconcile but will refuse to start runs",
              {
                asked: SELECTED_HARNESS.unknown.join(", "),
                known: [...KNOWN_DRIVERS, "0"].join(", "),
              },
            ),
      ).pipe(Layer.merge(withoutHarness))
    : Layer.mergeAll(
        runSupervisorLayer,
        // The budget is configuration and the only thing this root tells the plan
        // supervisor; everything else it needs is a service below. `FleetStore` is a
        // requirement `RunSupervisor` does not have, because a round runs in a directory
        // this installation lays out rather than in the operator's own folder.
        PlanSupervisor.layerWith({ budget: PLANNER_ROUND_BUDGET }).pipe(
          // The same instance as the one merged below: a goal the planner finishes has its
          // pending critical actions withdrawn (slice 6a fix 1).
          Layer.provide(goalCriticalActionsLayer),
        ),
        // The goal conversations, in this graph rather than inside the listener's, for the
        // reason the plan supervisor is here: it holds every live goal session and each
        // one's credential, and a second instance built in the router's own memo map would
        // mint credentials into a registry the MCP middleware does not read — the `401`
        // failure recorded on `endpoint` below, which was observed once already for
        // workers.
        goalConversationsLayer,
        // Critical actions (slice 6a): over this graph's run supervisor and goal
        // conversations, so an Approve once delivers through the supervisor that runs the
        // worker and the answer reaches the session this process holds.
        goalCriticalActionsLayer,
        // Opens a round from a target and a goal, which is all the goal agent's tool has.
        // `provideMerge` below puts it in this graph's context so it can be handed across
        // the listener's memo-map boundary as a value.
        HarnessSessionStatus.layer,
        // The scope importer, in this graph for the reason the two supervisors above are
        // in it: it forks a fiber per import into its own layer scope, holds that import's
        // credential, and is driven from the browser API — so there has to be exactly one,
        // built here, handed to the listener as a value.
        ScopeImporter.layer,
        // Triage (findings loop F4), in this graph for the importer's reason: it holds each
        // triager session's scope and credential, the worker endpoint waits on it and the
        // triager endpoint tells it a verdict is in — so there is exactly one, handed to
        // the listener as a value.
        triageLayer({ budgetMs: SETTINGS.triageBudgetMs }),
        // A finding intent's reports (findings loop F6b-1), for triage's reason: it holds
        // each check's session and credential, the worker endpoint submits and waits on it,
        // and the triager's and reviewer's endpoints tell it a verdict is in. It tells a
        // worker its verdict is ready through this graph's one run supervisor.
        reportReviewLayer({ holdMs: SETTINGS.reportVerdictHoldMs }).pipe(
          Layer.provide(runSupervisorLayer),
        ),
      ).pipe(
        // One resolver for the process, provided to all three: a second would be a second
        // set of built harnesses, each reading its catalogue again.
        Layer.provideMerge(harnessResolverLayer(configured)),
        Layer.provide(targetStores),
        Layer.provide(fleet),
        Layer.provide(credentials),
        // `provideMerge`, so the bus the supervisor publishes to is also in this graph's
        // context and can be handed to the browser API below. With `provide` it was the
        // supervisor's private dependency, which was right while nothing subscribed.
        Layer.provideMerge(RunNarrations.layer),
        // `provideMerge`, so the one progress registry is in this graph's context and can
        // be handed to *both* the importer's toolkit (inside the listener) and the browser
        // API's read. The importer above requires it; everything else just reads it.
        Layer.provideMerge(ScopeImportProgress.layer),
        // What each running worker has done so far (goal-loop slice 5a): the run supervisor
        // writes it, a round's briefing reads it for "Running now". One instance, in this
        // graph, so both supervisors see the same one.
        Layer.provideMerge(WorkerActivity.layer),
        // Every settled attempt, announced (slice 6a fix 1): the run supervisor publishes,
        // the critical actions withdraw what waited on it. One hub, so both see it.
        Layer.provideMerge(AttemptSettlements.layer),
        // Every committed end_attempt (bug-forge C3 fix 2, M1): the worker endpoint publishes,
        // the run supervisor ends that worker's session. One hub, handed to the listener below.
        Layer.provideMerge(AttemptEnds.layer),
        // Where a wind-down says a triage must be cut short (findings loop F4): the run
        // supervisor publishes, triage ends that triager's session. One hub.
        Layer.provideMerge(TriageCuts.layer),
        // The goal loop's signals (slice 6c): both supervisors, the planner's tools and the
        // browser API publish into this one hub, and the goal loop reads it.
        Layer.provideMerge(LoopSignals.layer),
        // Every live session's task and write gate (goal port slice F): the supervisors and
        // the goal conversations register into it, `bit_read_task` and the gated tools read
        // it. One instance, handed to the listener below as a value.
        Layer.provideMerge(SessionTasks.layer),
        // The placement guide's guided set (placement guide round): the run supervisor
        // re-arms a session on a compaction, the worker endpoint reads it. One instance,
        // handed to the listener below as a value.
        Layer.provideMerge(PlacementGuide.layer),
        // bit's skills (thin briefing D6): every session the supervisors and the
        // conversations open is handed its role's, checked against the build first.
        Layer.provideMerge(BitSkills.layer(SKILLS_DIRECTORY)),
        Layer.provide(workerEndpoints.layer),
        // The same reference the listener below is given, so the supervisor reads the map
        // the MCP middleware writes. See `callCounter`.
        Layer.provide(callCounter),
      );

/**
 * The agent graph with the goals' wind-down on top (slice 6d, bug-forge B): it drives both
 * supervisors, so it sits above them, and the browser API reads its status and pokes it as
 * the one instance — handed across the listener's memo-map boundary with the others.
 */
const agentGraph = (
  configured.length === 0
    ? GoalWindDowns.none
    : GoalWindDowns.layer({ windowMs: SETTINGS.windDownMs }).pipe(
        Layer.provide(targetStores),
        Layer.provide(fleet),
      )
).pipe(
  // YOLO mode (round yolo1) above the agent graph: the one instance the goal's switch, the
  // goal agent's question and the goal loop go through, over this graph's triage and
  // reports. A server without a harness has it too: it turns nothing on, and turns off.
  Layer.provideMerge(
    YoloRequests.layer.pipe(
      Layer.provideMerge(YoloMode.layer),
      Layer.provide(targetStores),
    ),
  ),
  Layer.provideMerge(agent),
);

/**
 * The listener, with the browser API's routes on it and the services it shares with the
 * rest of this process handed in as values rather than as layers.
 *
 * **This indirection fixes a real bug and closes a class of it, so it is worth reading
 * rather than skipping.** `ControlPlaneEndpoint` builds the router's application layer
 * through `HttpRouter.toWebHandler`, which builds it **in its own scope with its own memo
 * map** (`effect/src/http/HttpEffect.ts`, `toWebHandlerLayerWith`: it takes an optional
 * `memoMap` and is given none). So a layer *provided to* `extraRoutes` is built a second
 * time, independently of this graph — layer memoisation does not cross that boundary,
 * because the two builds do not share a memo map.
 *
 * That is why `ControlPlaneEndpoint.layer` yields its own services and re-provides them
 * with `Layer.succeed`: it is passing *instances* across the boundary rather than letting
 * them be rebuilt. Anything the browser API shares with the rest of the process has to
 * arrive the same way, and the failure when it does not is silent and bad.
 *
 * Observed against a live server before this was written. `browserApiRoutes` had
 * `Layer.provide(agent)`, so the supervisor the compose box started runs through was a
 * *second* instance with a *second* `McpCredentials` map. It minted a credential into its
 * own map; the MCP route's auth middleware resolved against this graph's. The harness
 * connected with a perfectly good token and was answered `401 unknown_or_expired`, so the
 * worker had no `record_observation` tool at all — and nothing failed loudly, because a
 * worker with no tools is a worker that simply never records anything. The same mechanism
 * was already giving the browser API its own `TargetStores`, which is a second set of
 * SQLite handles on the same files; the comment on `targetStores` claimed one instance per
 * process and was wrong before this slice touched it.
 *
 * `Layer.unwrap` over `Effect.context` is how the instances get in: the three services the
 * browser API shares are read out of *this* graph and handed to its routes as a context,
 * so there is exactly one of each in the process and the compose box drives the same
 * supervisor whose credentials the MCP route accepts.
 *
 * `BrowserSessions` is deliberately **not** in that set and is still provided inside. It
 * is shared with nothing, and keeping it there is what makes "nothing else in this process
 * can reach the browser session registry" true rather than merely intended; being built in
 * the inner memo map is harmless for a service only the guard uses. The MCP credentials
 * beside it are a separate service with a separate map, and neither resolver can see the
 * other's tokens.
 */
const endpoint = Layer.unwrap(
  Effect.map(
    Effect.context<
      | FleetStore
      | TargetStores
      | RunSupervisor
      // The plan supervisor, for exactly the reason `RunSupervisor` is here: the browser
      // API's "Plan next" has to drive the *same* supervisor whose round credentials the
      // MCP endpoint accepts. A second instance built inside the router's own memo map
      // would have its own `McpCredentials`, and the planner would connect with a good
      // token and be answered `401` — the failure the comment above this block describes,
      // which was observed once already for workers.
      | PlanSupervisor
      // The goal conversations, for `PlanSupervisor`'s reason exactly: the browser's
      // composer has to talk to the *same* service whose goal credentials the MCP endpoint
      // accepts, and whose sessions this process's shutdown closes.
      | GoalConversations
      // The critical actions (slice 6a), for the same reason: the dock's answer and the
      // goal agent's tool must reach the one instance whose pending rows they settle.
      | GoalCriticalActions
      // The round opener, so the goal agent's `wake_planner` and the browser's "Plan next"
      // assemble one answer to where planning happens.
      | RoundOpener
      | HarnessResolver
      // The narration bus, for the same reason as the four above and with the same
      // consequence if it were rebuilt instead: the supervisor would publish into one
      // `PubSub` and the live transcript would subscribe to another, so a run would narrate
      // to nobody and the transcript would show the record and never the activity.
      | RunNarrations
      // The scope importer, for `GoalConversations`' reason exactly: it holds every live
      // import's fiber, scope and credential, and a second instance inside the router's
      // own memo map would mint importer credentials into a registry the MCP middleware
      // does not read. The import would connect with a good token and be offered no
      // tools, which for this role means a session that reads pages and writes nothing.
      | ScopeImporter
      // The progress registry, handed to *both* halves below: the importer's toolkit
      // records calls into it and the browser API reads them out. One instance, or the
      // panel is a receipt for writes it cannot see.
      | ScopeImportProgress
      // Every live session's task and write gate (goal port slice F).
      | SessionTasks
      // The placement guide's guided set (placement guide round).
      | PlacementGuide
      // The goal loop's one signal hub (slice 6c): the browser API's approvals, reopens,
      // settings saves and pauses publish into the hub the loop reads.
      | LoopSignals
      // The committed-end hub (bug-forge C3 fix 2, M1): the worker endpoint's end_attempt
      // publishes into the one the run supervisor reads.
      | AttemptEnds
      // Triage (findings loop F4): the worker endpoint waits on it, the triager endpoint
      // tells it a verdict is in, and the browser API's Re-triage starts a check through it.
      | Triage
      // A finding intent's reports (findings loop F6b-1): the worker endpoint submits and
      // waits, the triager's and reviewer's endpoints tell it a verdict is in, and the
      // browser API's decisions go through it.
      | ReportReview
      // What running workers have done (goal-loop slice 5a): the browser's briefing panel
      // shows "Running now" from the one registry the run supervisor writes.
      | WorkerActivity
      // The goals' wind-down (slice 6d): Pause and End poke the one driver, and the goal's
      // view reads its status.
      | GoalWindDowns
      // YOLO mode and the goal agent's question about it (round yolo1): the switch and the
      // dock's answer reach the instances whose tries and pending rows they settle.
      | YoloMode
      | YoloRequests
    >(),
    (shared) =>
      ControlPlaneEndpoint.layer({
        port: PORT,
        host: HOST,
        // A worker session's first record_observation is answered with the placement
        // guide and records nothing (placement guide round, `mcp/placementGuide.ts`).
        // The one guided set, which the run supervisor re-arms on a compaction.
        placementGuide: Context.get(shared, PlacementGuide),
        // Bun's 128 MiB, or the upload total and 8 MiB for the message and the form's own
        // framing when an operator raised the total past it.
        maxRequestBodySize: Math.max(
          128 * 1024 * 1024,
          UPLOAD_MAX_TOTAL_BYTES + 8 * 1024 * 1024,
        ),
        // The planner's `list_harnesses`, as a list of values rather than as the resolver.
        // Read out of *this* graph's context and reduced by `plannerHarnessesOf`, which is
        // where the "no credential material reaches a planner" claim lives. Handing the
        // resolver over instead would put a `HarnessResolver` requirement inside the
        // router's own memo map, and that memo map builds what it is given — a second set
        // of built harnesses.
        harnesses: PlannerHarnesses.ofListings(
          Context.get(shared, HarnessResolver).instances,
        ),
        /**
         * The two planning operations the goal agent's tools reach, as built functions.
         *
         * Read out of *this* graph's context and handed over as a value, for the reason
         * `harnesses` is one and with a worse failure if it were not: `GoalPlanning`
         * required inside the router's memo map would be satisfied by a **second**
         * `PlanSupervisor`, with its own fiber map and its own goal claims — so a round the
         * goal agent woke would be invisible to the browser's own round list and to the
         * startup sweep's view of what this process is driving.
         *
         * `RoundOpener` is built here too and for the same reason: it closes over this
         * graph's `FleetStore` and `PlanSupervisor`, so the directory layout the goal agent
         * gets is the one the browser's "Plan next" uses.
         */
        planning: Layer.succeed(
          GoalPlanning,
          GoalPlanning.of({
            steer: Context.get(shared, PlanSupervisor).steer,
            openRound: Context.get(shared, RoundOpener).open,
            // The goal agent's worker tools (slice 6a): a message sent at once goes through
            // this graph's run supervisor; a critical one through this graph's critical
            // actions, which hold it for the operator.
            // Both go through the critical actions (fix 2, F1): one receipt per operation id
            // across both tables, so a message sent at once and a critical one can never
            // share one.
            messageWorker: Context.get(shared, GoalCriticalActions).messageNow,
            requestCritical: Context.get(shared, GoalCriticalActions).request,
            requestYolo: Context.get(shared, YoloRequests).request,
            // `edit_goal`'s confirmation (round goaldef): whether the operator has spoken
            // to the session since a change was proposed, from this graph's conversations.
            operatorInputs: Context.get(shared, GoalConversations)
              .operatorInputs,
          }),
        ),
        /**
         * The ceiling the goal agent's own `get_goal_briefing` reads under.
         *
         * **The same number the three other briefing call sites get**, which is the whole
         * of this line: the panel below and `RoundOpener` already receive
         * `GOAL_BRIEFING_MAX_CHARS`, and the goal toolkit used to receive nothing and read
         * the default. An operator who raised the variable then had rounds open fine while
         * the agent's own read refused, naming a figure that appears nowhere in their
         * environment. Decision 11 says the *configured* ceiling refuses.
         */
        briefingCeiling: GoalBriefingCeiling.at(GOAL_BRIEFING_MAX_CHARS),
        // The worker chain's tools (goal-loop slice 5a): `steer_attempt` through this
        // graph's supervisor, `read_attempt`'s transcript through this graph's resolver.
        workers: Layer.mergeAll(
          Layer.succeed(WorkerSteering, {
            steer: Context.get(shared, RunSupervisor).steer,
          }),
          // `stop_attempt` (slice 6c) through the same supervisor, and the loop's signals
          // `create_exploration_intent` announces an intent promoted open on.
          Layer.succeed(WorkerStopping, {
            stop: Context.get(shared, RunSupervisor).plannerStop,
          }),
          // A constraint the butler approves is told to the workers it reaches through the
          // same supervisor (surface tree ST3b-2).
          Layer.succeed(ConstraintNotices, {
            tell: Context.get(shared, RunSupervisor).tellConstraintChange,
          }),
          // A fact that followed a gRPC re-declaration, the same way (surface tree ST4).
          Layer.succeed(FactNotices, {
            tell: Context.get(shared, RunSupervisor).tellFactChange,
          }),
          // An option the goal agent set, the same way (round contexts4).
          Layer.succeed(PermissionNotices, {
            tell: Context.get(shared, RunSupervisor).tellPermissionChange,
          }),
          Layer.succeed(LoopSignals, Context.get(shared, LoopSignals)),
          // `end_attempt` announces its committed end on the hub the supervisor reads (M1).
          Layer.succeed(AttemptEnds, Context.get(shared, AttemptEnds)),
          Layer.succeed(HarnessResolver, Context.get(shared, HarnessResolver)),
          // Triage (findings loop F4): `record_observation` waits on it and
          // `submit_verdict` tells it. The one instance, for `planning`'s reason.
          Layer.succeed(Triage, Context.get(shared, Triage)),
          // The reports (F6b-1): submit_report, await_report_verdict and both verdicts.
          Layer.succeed(ReportReview, Context.get(shared, ReportReview)),
        ),
        /**
         * The registry the importer's tool calls land in, as the one instance.
         *
         * Read out of *this* graph's context and handed over as a value, for the reason
         * `harnesses` is one. The failure if it were required instead is the quietest of
         * any on this list: the importer's toolkit would record into the map built inside
         * the router's memo map, the panel would read the one built here, every entry and
         * asset would land correctly in SQLite, and the "Loading the scope" panel would
         * show an import that had made no calls at all. Nothing would error.
         */
        scopeImports: Layer.succeed(
          ScopeImportProgress,
          Context.get(shared, ScopeImportProgress),
        ),
        // The one task registry (goal port slice F), for `planning`'s reason: a second one
        // built inside the router's memo map would hold no session, so every gate would be
        // open and every `bit_read_task` would find nothing.
        tasks: Layer.succeed(SessionTasks, Context.get(shared, SessionTasks)),
        // The browser's routes, and the only ones a peer on the network reaches when
        // `BIT_HOST` exposes the listener (`networkReach.ts`). Any other route set belongs
        // in `extraRoutes`, which answers loopback only.
        networkRoutes: Layer.mergeAll(
          // A release serves its web build on this port too (release design §2); from
          // source the folder does not exist, nothing is added, and Vite serves the app.
          existsSync(join(WEB_APP_DIRECTORY, "index.html"))
            ? webAppRoutes(WEB_APP_DIRECTORY)
            : Layer.empty,
          // The browser API and, with `BIT_ERROR_DSN`, the web app's error tunnel
          // (`errorTunnel.ts`): both are the browser's, so both answer the network.
          browserNetworkRoutes({
            workspaceRoot: WORKSPACE_ROOT,
            goalBriefingMaxChars: GOAL_BRIEFING_MAX_CHARS,
            uploadMaxBytes: UPLOAD_MAX_BYTES,
            uploadMaxFiles: UPLOAD_MAX_FILES,
            uploadMaxImageBytes: UPLOAD_MAX_IMAGE_BYTES,
            uploadMaxTotalBytes: UPLOAD_MAX_TOTAL_BYTES,
            errorReporting:
              ERROR_REPORTER === undefined || SETTINGS.errorDsn === undefined
                ? undefined
                : {
                    dsn: SETTINGS.errorDsn,
                    release: ERROR_REPORTER.release,
                    environment: ERROR_REPORTER.environment,
                  },
          }).pipe(
            // The stored password, always: `prepareFleet` has stored `BIT_PASSWORD` when it
            // was set (release design §3).
            Layer.provide(BrowserSessions.layer),
            Layer.provide(Layer.succeedContext(shared)),
            // `Layer.orDie` rather than a failure that propagates, and the reason is the
            // ordering below: `prepareFleet` has already opened and migrated
            // `control.sqlite` by the time this is built, so a `DatabaseError` here is not
            // "the control database is unmigratable" — that case has already failed startup
            // with its own message. It is the same file failing to open a second time, which
            // nothing in this process can report more usefully than a defect.
            Layer.orDie,
          ),
        ),
      }),
  ),
).pipe(
  Layer.provideMerge(credentials),
  Layer.provideMerge(callCounter),
  Layer.provide(targetStores),
);

/**
 * Startup reconciliation of attempts **and planner rounds**, across the whole fleet.
 *
 * This is a consequence of losing the pin, and it is a fix rather than a cost. The sweep
 * reads `attempts` out of a target's own `hunt.sqlite`, and this process used to hold
 * exactly one of those — so a process serving three engagements reconciled one of them and
 * left the other two's rows `running` forever, with their write fences never bumped. There
 * is no single `ObservationStore` to provide any more, so the only way to write this is
 * the right way: ask the registry what targets there are, and sweep each one's file.
 *
 * Archived targets are skipped. An archived engagement is one nobody is working on, so an
 * attempt row inside it is not a question about what is running now; opening its file to
 * ask would also undo the point of archiving it.
 *
 * **Rounds are swept here for a reason attempts do not have.** An attempt left `running`
 * is a question about what happened. A *round* left `running` is also a blockage:
 * `openRound` refuses a second running round on a goal, so until this sweep moves the row
 * that goal takes no further rounds at all — the same class of bug an intent claim
 * outliving its process produced in slice 2. The sweep still reconciles rather than
 * guesses; what it adds is that an honest `uncertain` also frees the goal.
 *
 * **One target that will not open does not stop the others.** That is the fleet's
 * partial-failure policy (`persistence/fleet.ts`) applied to recovery: a refusal is logged
 * by name and the sweep carries on, because a missing folder in one engagement must not
 * leave another engagement's attempts unreconciled.
 *
 * It runs after the layer graph is built, so the listener is accepting while it works.
 * That window is narrower than it looks: this process mints credentials only through the
 * supervisor, and the supervisor cannot be asked for one until the MCP URL is published —
 * which happens on the line above the call to this.
 */
/**
 * One target the sweep got through, and what it concluded about its attempts.
 *
 * The handover between the two halves of S7, and the reason it is a value rather than a
 * second read: the continuation pass acts on what reconciliation *concluded*, so it cannot
 * be called about an attempt nothing terminalized. A target the sweep could not open is not
 * in this list at all, and nothing of it is continued.
 */
interface SweptTarget {
  readonly targetId: string;
  readonly attempts: readonly Reconciliation[];
}

/**
 * When this process started, taken when the module loads — before the layer graph, so before
 * the listener accepts anything. The startup sweep runs after the listener accepts goal,
 * planner and challenger work, so it sweeps only what started before this moment
 * (slice 4a review 3's carry-over, 4a): a round this process opens while the sweep runs, and
 * a steer queued into it, are this process's own.
 */
const PROCESS_STARTED_AT = Date.now();

const reconcile = Effect.gen(function* () {
  if (!SETTINGS.reconcileOnStart) {
    console.log("startup reconciliation skipped (RECONCILE_ON_START=0)");
    return [] as readonly SweptTarget[];
  }
  const registry = yield* FleetStore;
  const stores = yield* TargetStores;
  const critical = yield* GoalCriticalActions;
  const yoloRequests = yield* YoloRequests;
  const rows = yield* registry.targets();
  // And never a round this process is driving, whatever its start time.
  const driving = new Set(
    (yield* (yield* PlanSupervisor).running).map((round) => round.roundId),
  );
  const sweptTargets: SweptTarget[] = [];
  let swept = 0;
  let attempts = 0;
  let rounds = 0;
  for (const row of rows) {
    if (row.archivedAt !== undefined) continue;
    const outcome = yield* Effect.result(
      Effect.scoped(
        Effect.flatMap(stores.open(row.targetId), (store) =>
          // Both sweeps in one borrow of this target's store, because they answer one
          // question — what did the last process leave unsettled in this file? — and two
          // borrows would be two reference counts on the same handle for no gain. The
          // order between them does not matter: they touch different tables and neither
          // reads the other's rows.
          Effect.gen(function* () {
            return {
              attempts: yield* reconcileUnsettledAttempts(),
              rounds: yield* reconcileRunningRounds({
                startedBefore: PROCESS_STARTED_AT,
                driving,
              }),
            };
          }).pipe(Effect.provideService(ObservationStore, store)),
        ),
      ),
    );
    if (outcome._tag === "Failure") {
      console.error(
        `startup reconciliation: ${row.targetId} could not be reconciled — ${outcome.failure.message}`,
      );
      continue;
    }
    // The critical actions a stopped server left pending (slice 6a), through the service
    // that answers them (fix 2, F2): each under its permit, and never one this process's
    // Approve once already claimed.
    const settledCritical = yield* critical.sweep(
      row.targetId,
      PROCESS_STARTED_AT,
    );
    // The goal agents' open questions about YOLO mode, the same way (round yolo1).
    for (const requestId of yield* yoloRequests.sweep(
      row.targetId,
      PROCESS_STARTED_AT,
    ))
      console.log(
        `  ${row.targetId}: ${requestId}  question about YOLO mode pending->withdrawn`,
      );
    for (const actionId of settledCritical.withdrawn)
      console.log(
        `  ${row.targetId}: ${actionId}  critical action pending->withdrawn`,
      );
    for (const actionId of settledCritical.cut)
      console.log(
        `  ${row.targetId}: ${actionId}  critical action claimed->approved (cut by the stop)`,
      );
    swept += 1;
    attempts += outcome.success.attempts.length;
    rounds += outcome.success.rounds.length;
    // Carried out of here for the continuation pass, which acts on what the sweep
    // *concluded* rather than re-reading the rows — so there is no way to continue
    // something this pass did not terminalize first (S7.1).
    sweptTargets.push({
      targetId: row.targetId,
      attempts: outcome.success.attempts,
    });
    for (const entry of outcome.success.attempts)
      console.log(`  ${row.targetId}: ${renderReconciliation(entry)}`);
    for (const entry of outcome.success.rounds)
      console.log(`  ${row.targetId}: ${renderRoundReconciliation(entry)}`);
  }
  console.log(
    attempts === 0 && rounds === 0
      ? `startup reconciliation: no attempt or planner round was left unsettled across ${String(swept)} target(s)`
      : `startup reconciliation: ${String(attempts)} attempt(s) and ${String(rounds)} planner round(s) across ${String(swept)} target(s)`,
  );
  return sweptTargets as readonly SweptTarget[];
});

/**
 * The environment variable that writes the global continuation setting.
 *
 * `on`/`1` or `off`/`0` is stored in `control.sqlite`, and what is stored is what later
 * boots read, so it only has to be passed once. A value that is neither **stops startup**
 * (`@bit/env`): a server that cannot tell what it was told does not prompt a model (S7.4,
 * "never resume on a guess"), and nothing is stored. The reasons are on its catalogue entry.
 */
const CONTINUATION_ENV_VAR = CATALOGUE.continuation.name;

/**
 * The turn that gets dispatched after the sweep: S7's second half.
 *
 * **Everything half-finished has already been terminalized by the time this runs**, and
 * that is the one property S7.1 asks for. It is arranged by two independent things rather
 * than by this function being careful: it takes the sweep's own conclusions as its input
 * (`SweptTarget`), and the store refuses to open a replacement for an attempt that is still
 * `running`. A target the sweep could not open contributes nothing here.
 *
 * Two passes per target, both on one borrow of its store: queue what is owed, then dispatch
 * it. `recovery/continuationDispatcher.ts` carries the argument for the split and for what
 * each check protects.
 *
 * **The operator's switch is read per target, before anything is queued.** A target with
 * continuation off is skipped with one line and leaves no rows behind — the alternative,
 * queueing and then cancelling, would write an event and an outbox row on every boot for a
 * feature the operator has turned off. The cap's refusals *are* written, because a crash
 * loop is exactly when a durable trace is worth having.
 *
 * `CONTINUE_ON_START=0` skips the whole thing for one boot without storing anything, for an
 * operator who wants to look at what the sweep did before a model is prompted. It is the
 * sibling of `RECONCILE_ON_START=0` and deliberately not the same variable: skipping
 * reconciliation leaves rows lying, while skipping this only means nothing is picked back
 * up — and the queued rows are still there on the next boot.
 */
const continueInterrupted = (swept: readonly SweptTarget[]) =>
  Effect.gen(function* () {
    if (!SETTINGS.continueOnStart) {
      console.log(
        "startup continuation skipped (CONTINUE_ON_START=0): nothing interrupted was picked back up, and anything already queued stays queued",
      );
      return;
    }
    const asked = SETTINGS.continuation;
    const registry = yield* FleetStore;
    if (asked !== "unset") {
      const stored = yield* Effect.result(
        registry.setSetting(CONTINUATION_SETTING, asked),
      );
      console.log(
        stored._tag === "Success"
          ? `continuation after a restart: ${asked}, from ${CONTINUATION_ENV_VAR} and now stored in control.sqlite (per target: '${continuationSettingFor("<targetId>")}')`
          : `continuation after a restart: ${CONTINUATION_ENV_VAR}=${asked} could not be stored (${stored.failure.message}); the stored setting still decides`,
      );
    }
    if (swept.length === 0) return;

    const stores = yield* TargetStores;
    const supervisor = yield* RunSupervisor;
    const importer = yield* ScopeImporter;
    const conversations = yield* GoalConversations;
    const resolver = yield* HarnessResolver;
    let queued = 0;
    let sent = 0;
    let refused = 0;
    let switchedOff = 0;
    let chained = 0;

    for (const target of swept) {
      const row = yield* Effect.result(registry.target(target.targetId));
      if (row._tag === "Failure" || row.success === undefined) {
        console.error(
          `startup continuation: ${target.targetId} is not readable in the registry, so nothing of it was continued`,
        );
        continue;
      }
      const engagement = row.success;
      const policy = yield* continuationAllowed({
        fleet: registry,
        targetId: target.targetId,
      });
      if (policy._tag === "off") {
        switchedOff += 1;
        console.log(
          `startup continuation: ${target.targetId} — ${policy.detail}`,
        );
        continue;
      }

      const deliver = continuationDelivery({
        supervisor,
        importer,
        conversations,
        targetId: target.targetId,
        workspace: engagement.workspacePath ?? WORKSPACE_ROOT,
        targetFolder: engagement.workspacePath !== undefined,
        title: `bit: ${engagement.name}`,
      });

      const outcome = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(stores.open(target.targetId), (store) =>
            Effect.gen(function* () {
              const queueing = yield* enqueueContinuations({
                targetId: target.targetId,
                attempts: target.attempts,
              });
              const dispatched = yield* dispatchContinuations({
                targetId: target.targetId,
                policy,
                routing: {
                  deliver,
                  summarise: (input) =>
                    readTranscriptSummary({ resolver, ...input }),
                  leaseOwner: `pid:${String(process.pid)}`,
                },
              });
              return { decided: queueing.decided, dispatched };
            }).pipe(Effect.provideService(ObservationStore, store)),
          ),
        ),
      );
      if (outcome._tag === "Failure") {
        console.error(
          `startup continuation: ${target.targetId} could not be continued — ${outcome.failure.message}`,
        );
        continue;
      }
      for (const entry of outcome.success.decided) {
        if (entry.chain === true) {
          chained += 1;
          console.log(
            `  ${target.targetId}: ${renderContinuationDecided(entry)}`,
          );
          continue;
        }
        if (entry.outboxId === undefined) continue;
        queued += 1;
        console.log(
          `  ${target.targetId}: ${renderContinuationDecided(entry)}`,
        );
      }
      for (const entry of outcome.success.dispatched) {
        if (entry.status === "succeeded") sent += 1;
        else refused += 1;
        console.log(
          `  ${target.targetId}: ${renderContinuationDispatched(entry)}`,
        );
      }
    }
    /*
     * Three sentences and not one, because "nothing was continued" has three different
     * meanings and only one of them is the quiet success. A target this server was told not
     * to continue may well have had work interrupted — saying nothing was interrupted there
     * would be a claim this pass never established, which is the class of thing the whole
     * slice is about.
     */
    console.log(
      queued > 0 || sent > 0 || refused > 0
        ? `startup continuation: ${String(queued)} queued, ${String(sent)} dispatched, ${String(refused)} not sent${chained > 0 ? `; ${String(chained)} interrupted chain attempt(s) not continued, their intents waiting for Resume in another worker…` : ""}`
        : chained > 0
          ? `startup continuation: ${String(chained)} interrupted chain attempt(s) not continued automatically — their intents wait for Resume in another worker…; nothing else was interrupted`
          : switchedOff > 0
            ? `startup continuation: switched off for ${String(switchedOff)} target(s), so nothing was asked about or continued on ${switchedOff === 1 ? "it" : "them"}`
            : "startup continuation: nothing was interrupted by the loss of a process, so nothing was continued",
    );
  });

/**
 * Gives back intent claims a dead process left with no attempt to settle them.
 *
 * Fleet-wide and with the attempt sweep's partial-failure policy: a target that will not open
 * is logged by name and the rest are still done. **It runs before the worker endpoints are
 * published, and that ordering is the whole safety argument.** A live claim and an orphan
 * look alike to it (a claim with no attempt row), and `RunSupervisor.start` waits for these
 * endpoints *before* it claims an intent, so until they are published no start in this
 * process holds a claim for it to take. Publish them earlier, or run this later, and a
 * start's claim can be returned to `open` from under it. Requests that arrive in the
 * meantime are held, not refused.
 */
/**
 * Drives every waiting worker chain on, after the sweep has settled what a dead process left
 * running (goal-loop slice 5a). An attempt the sweep settled `uncertain` sends its intent back
 * to open; one that finished hands over to the next worker, without a summary — its session
 * went with the old process.
 */
const resumeWorkerChains = Effect.gen(function* () {
  const registry = yield* FleetStore;
  const supervisor = yield* RunSupervisor;
  const rows = yield* registry.targets();
  const driven = yield* supervisor.resumeChains(
    rows
      .filter((row) => row.archivedAt === undefined)
      .map((row) => ({
        targetId: row.targetId,
        workspace: row.workspacePath ?? WORKSPACE_ROOT,
        targetFolder: row.workspacePath !== undefined,
        title: `bit: ${row.name}`,
      })),
  );
  if (driven > 0)
    console.log(
      `startup: ${String(driven)} worker chain(s) driven on from their stored position`,
    );
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logError("worker chains could not be driven on at startup", {
      cause,
    }),
  ),
);

const releaseOrphans = Effect.gen(function* () {
  if (!SETTINGS.reconcileOnStart) return;
  const registry = yield* FleetStore;
  const stores = yield* TargetStores;
  const rows = yield* registry.targets();
  let total = 0;
  for (const row of rows) {
    if (row.archivedAt !== undefined) continue;
    const outcome = yield* Effect.result(
      Effect.scoped(
        Effect.flatMap(stores.open(row.targetId), (store) =>
          releaseOrphanedClaims().pipe(
            Effect.provideService(ObservationStore, store),
          ),
        ),
      ),
    );
    if (outcome._tag === "Failure") {
      console.error(
        `startup reconciliation: ${row.targetId} intent claims could not be reconciled — ${outcome.failure.message}`,
      );
      continue;
    }
    total += outcome.success.length;
    for (const claim of outcome.success)
      console.log(`  ${row.targetId}: ${renderReleasedClaim(claim)}`);
  }
  if (total > 0) {
    console.log(
      `startup reconciliation: ${String(total)} intent claim(s) released`,
    );
  }
});

const program = Effect.gen(function* () {
  const control = yield* ControlPlaneEndpoint;
  // First, and before the URL below is published; see `releaseOrphans`.
  yield* releaseOrphans;
  // Before reconciliation, deliberately. The listener is already accepting by the time
  // this runs, so the sooner the URL is answerable the smaller the window in which a start
  // would have to wait for it. Reconciliation can take as long as the harness takes to
  // answer about every unsettled attempt.
  yield* workerEndpoints.publish({
    mcp: control.mcpUrl,
    plannerMcp: control.plannerMcpUrl,
    fallbackMcp: control.fallbackMcpUrl,
    evaluatorMcp: control.evaluatorMcpUrl,
    workerEvaluatorMcp: control.workerEvaluatorMcpUrl,
    challengerMcp: control.challengerMcpUrl,
    butlerMcp: control.butlerMcpUrl,
    triagerMcp: control.triagerMcpUrl,
    reviewerMcp: control.reviewerMcpUrl,
    goalMcp: control.goalMcpUrl,
    importerMcp: control.importerMcpUrl,
  });
  /*
   * The two halves of S7, in the order the whole slice rests on: terminalize everything a
   * dead process left non-terminal, and only then dispatch the turns that carry the work
   * on. `continueInterrupted` takes the sweep's own conclusions as its argument, so the
   * ordering is not a matter of these two lines being in this order — but they are in this
   * order, and the value passing between them is why they cannot be swapped.
   */
  const swept = yield* reconcile;
  yield* continueInterrupted(swept);
  // The chain survives a restart (goal-loop slice 5a): every intent whose chain waits on a
  // settled attempt is driven on from its stored position.
  yield* resumeWorkerChains;
  // Every wind-down a stopped server left (slice 6d): the sweep settled what ran and the
  // chains are driven on, so each finds nothing of its goal running and finishes.
  yield* (yield* GoalWindDowns).begin;
  // What a stopped server left of triage (findings loop F4): a positive it was checking is
  // recorded as awaiting a check and gets its one automatic re-triage, and every intent a
  // triage holds is looked at. Its signals wait in the loop's queue until the loop begins.
  yield* (yield* Triage).begin;
  // What a stopped server left of reports (findings loop F6b-1): their open runs closed,
  // each report a stage runs on given a fresh check, and proofs an acceptance left
  // uncopied copied.
  yield* (yield* ReportReview).begin;
  // Then the goal loop (slice 6c): heartbeats armed from startup and one dispatch check per
  // goal, only now the sweep is done and the chains are driven on — nothing it starts can
  // race them, and nothing starts twice.
  yield* (yield* GoalLoop).begin;
  /*
   * The launch scan (A10 T2, bug-forge D): every target's agent definitions folder, 10 s
   * after startup — the one automatic scan; Refresh is the other. Each scan copies the files
   * into the target's records, seeding an `agents/` that holds no `.md` file. Scoped to the
   * process, so a stop interrupts it; a failure is logged per target and the records stay.
   */
  const scanFleet = yield* FleetStore;
  const scanStores = yield* TargetStores;
  yield* Effect.forkScoped(
    Effect.andThen(
      Effect.sleep(LAUNCH_SCAN_DELAY_MS),
      scanEveryTargetsAgents(scanFleet, scanStores),
    ),
  );
  console.log(`bit control plane: ${control.healthUrl}`);
  // Said at every start, since it is the one setting that puts bit on the network. An
  // address that could not be bound was said by the listener already, in one sentence,
  // and is tried again (lan review L3).
  const listening = yield* control.listening;
  if (
    HOST !== undefined &&
    HOST !== "127.0.0.1" &&
    listening.missing === null
  ) {
    console.log(
      `  listening on ${hostPort(HOST, control.port)}${HOST === "0.0.0.0" || HOST === "::" ? ", every interface" : " as well as loopback"} (BIT_HOST): the web app, the browser API and health answer the network over plain HTTP; every agent route answers loopback only`,
    );
  }
  console.log(`  mcp, worker tools (bearer required):  ${control.mcpUrl}`);
  console.log(
    `  mcp, planner tools (bearer required): ${control.plannerMcpUrl}`,
  );
  console.log(
    `  mcp, fallback main agent tools (bearer required): ${control.fallbackMcpUrl}`,
  );
  console.log(
    `  mcp, main agent evaluator tools (bearer required): ${control.evaluatorMcpUrl}`,
  );
  console.log(
    `  mcp, worker evaluator tools (bearer required): ${control.workerEvaluatorMcpUrl}`,
  );
  console.log(
    `  mcp, challenger tools (bearer required): ${control.challengerMcpUrl}`,
  );
  console.log(
    `  mcp, butler tools (bearer required):  ${control.butlerMcpUrl}`,
  );
  // V2(chat): the pre-execution policy gate and its unauthenticated decide route were
  // removed on 2026-11-06 at the operator's request; the harnesses run on the operator's
  // own settings (`claudeCodeClient.ts`'s header says what bit pre-approves).
  console.log(
    `  policy gate: none — each harness runs on the operator's own settings`,
  );
  console.log(`  browser api (session bearer): ${control.origin}${API_PREFIX}`);
  console.log(`  folder picker root: ${WORKSPACE_ROOT}`);
  // Which agent ran a run is provenance, so which agent this process *can* run is worth
  // one line at startup rather than a guess from the absence of an error.
  console.log(
    INSTANCE_CONFIG === undefined
      ? `  harness (HARNESS): ${renderSelection(SELECTED_HARNESS)}`
      : `  harness instances (${HARNESS_INSTANCES_SETTING}): ${SETTINGS.harnessInstances ?? ""}, ${String(INSTANCE_CONFIG.length)} configured${
          // Not read at all while the file is set, so a malformed one is named here
          // rather than stopping startup (as before the goal port; P1 review, L4).
          ignoredSettings(ALL_KEYS)
            .map(
              (ignored) =>
                ` — ${ignored.name}='${ignored.value ?? ""}' is ignored while ${ignored.because} is set`,
            )
            .join("")
        }`,
  );
  // What an operator actually gets, which is not the same list: a configured instance that
  // would not start is reported here with its reason rather than left to be discovered by
  // a refused run.
  const resolver = yield* HarnessResolver;
  for (const listing of resolver.instances) {
    console.log(
      `    ${listing.instance.instanceId}: ${
        listing.status === "ready"
          ? `ready, ${listing.instance.version}, ${String(listing.instance.models.length)} model(s), default ${listing.instance.defaultModel}${listing.isDefault ? " — this server's default instance" : ""}${listing.instance.notice === undefined ? "" : `. ${listing.instance.notice}`}`
          : `unusable — ${listing.reason ?? "no reason given"}`
      }`,
    );
  }
  if (resolver.defaultInstanceId === undefined) {
    console.log(
      "    no harness instance is usable, so every run is refused by name",
    );
  }
  const supervisor = yield* RunSupervisor;
  const alreadyRunning = yield* supervisor.running;
  console.log(
    `  runs supervised right now: ${String(alreadyRunning.length)} (a fresh process supervises none; rows left by an old one are the sweep's)`,
  );
  // The same claim for the second supervisor, and this line is also what makes the layer
  // demonstrably *built* in this graph rather than merely merged into it: a plan supervisor
  // that was never constructed would have no fiber map, so nothing would settle a round in
  // flight when this process is asked to stop.
  const planner = yield* PlanSupervisor;
  const planning = yield* planner.running;
  console.log(
    `  planner rounds supervised right now: ${String(planning.length)} (a goal's Intents per round, capped at ${String(PLANNER_ROUND_BUDGET)} by PLANNER_ROUND_BUDGET)`,
  );
  console.log(
    `  goal briefing ceiling: ${String(GOAL_BRIEFING_MAX_CHARS)} characters, from GOAL_BRIEFING_MAX_CHARS (a goal over it is refused, never shortened)`,
  );
  // Already open if the signal landed while we were still booting, in which case this
  // returns straight away. See `shutdownRequested`.
  yield* shutdownRequested.await;
});

// Three steps, in an order that is load-bearing at both joints.
//
// Orphaned harness processes go **first**, before anything of ours is spawned: the record
// they are found in is scoped to the installation, not to a process, so a sweep running
// any later would see this process's own child and be unable to tell it from a leak.
//
// The fleet is then prepared *before* the layer graph that opens a target's store is
// built, because `targetStoreLayer` asks the registry whether that target migrated and
// refuses it when nothing has swept it. Running the sweep as part of the same layer would
// make that ordering a matter of luck.
const booted = await Effect.runPromiseExit(
  Effect.scoped(
    // `raceFirst`, so a signal arriving mid-boot interrupts the boot instead of being
    // acted on once it finishes: the loser is interrupted either way, and the scope this
    // sits inside still releases in reverse, so the listener closes and the harness child
    // is killed exactly as they are on a settled exit. `raceFirst` rather than `race`
    // because a boot that *fails* has to surface now — `race` would wait for the other
    // side, and the other side is a latch that nothing is going to open.
    Effect.raceFirst(
      Effect.andThen(
        Effect.andThen(
          Effect.andThen(reapOrphanedHarnesses, checkAgentContainment),
          Effect.andThen(
            prepareFleet.pipe(Effect.provide(fleet)),
            prepareSkills,
          ),
        ),
        program.pipe(
          Effect.provide(
            // The endpoint *requires* the three shared services now, because it hands them
            // to the browser API's routes as values rather than letting the router's own
            // build make its own copies. `provideMerge` satisfies that requirement and keeps
            // them reachable by `program`, which reconciles the fleet through the same
            // instances the browser and the MCP route use.
            Layer.provideMerge(
              endpoint,
              /**
               * The round opener on top of the graph it needs, which is why it is the
               * outer layer here rather than a sibling of the merge.
               *
               * It requires two of the services that merge produces — `PlanSupervisor` and
               * `FleetStore` — and siblings of a `mergeAll` do not satisfy each other.
               * `provideMerge` keeps both halves in the result, which is what `endpoint`
               * needs: it reads the opener *and* the supervisor out of this context and
               * hands both across the listener's own memo-map boundary as values.
               */
              /*
               * The goal loop (slice 6c) on top of the opener: it opens its rounds through
               * the same `RoundOpener` as Plan next and the goal agent, and starts its
               * workers through the same `RunSupervisor` as Run this intent.
               */
              GoalLoop.layer({
                heartbeatMs: SETTINGS.roundHeartbeatMs,
                workspaceRoot: WORKSPACE_ROOT,
              }).pipe(
                // The `goal-loop` cron monitor: one check-in per ten-minute window while
                // the server runs (design §6); without `BIT_ERROR_DSN`, nothing.
                Layer.provide(
                  ERROR_REPORTER === undefined
                    ? goalLoopMonitorNoop
                    : goalLoopMonitorLayer(ERROR_REPORTER),
                ),
                Layer.provideMerge(
                  RoundOpener.layer({
                    briefingMaxChars: GOAL_BRIEFING_MAX_CHARS,
                  }).pipe(
                    Layer.provideMerge(
                      Layer.mergeAll(agentGraph, targetStores, fleet),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      shutdownRequested.await,
    ),
  ).pipe(Effect.provide(LOGGERS)),
);
// A data folder this build must not write is refused in one sentence, like the other
// unusable startup inputs (goal port P2 review); any other failed boot is thrown as before.
//
// In a release, a start that no restart can fix exits with `FINAL_EXIT_STATUS`, which the
// service's `RestartPreventExitStatus` does not restart (release design §4): a backup due
// before a migration that could not be taken, a control database that did not migrate, and
// a folder another build wrote. Restarting into each would loop on the same sentence.
if (Exit.isFailure(booted)) {
  const final = finalStartupFailure(booted.cause);
  if (final !== undefined) {
    reportFailedBoot(final.sentence, booted.cause);
    await closeErrorReporting();
    console.error(
      final.kind === "control-migration" && RELEASE_VERSION !== undefined
        ? withRestoreAdvice(final.sentence, newestBackup())
        : final.sentence,
    );
    process.exit(RELEASE_VERSION === undefined ? 1 : FINAL_EXIT_STATUS);
  }
  const refusal = startupRefusal(booted.cause);
  if (refusal !== undefined) {
    reportFailedBoot(refusal, booted.cause);
    await closeErrorReporting();
    // In a release the likely cause is a downgrade, and the way back is a backup: named.
    console.error(
      RELEASE_VERSION === undefined
        ? refusal
        : withRestoreAdvice(refusal, newestBackup()),
    );
    process.exit(RELEASE_VERSION === undefined ? 1 : FINAL_EXIT_STATUS);
  }
  // Thrown, and reported by the SDK's uncaught-exception handler, which sends it before
  // the process exits.
  throw Cause.squash(booted.cause);
}

/**
 * Ends the process, because finishing the work is not the same thing as finishing. **This
 * line is the one that fixes the reported hang**; the latch above is what makes the path
 * into it the same at every moment of a boot.
 *
 * **The scope is already released by the time this runs** — the listener is closed, the
 * harness child is killed, the databases are shut. Measured after a `SIGINT` under
 * `bun --watch`: the health route refuses the connection and the harness child is
 * gone, while the process itself is still there, indefinitely. So this is not a way of
 * skipping cleanup; cleanup has already happened and nobody has left.
 *
 * What keeps it there is `bun --watch`, which holds the process open after the module
 * settles so it can re-run it on the next edit — measured on its own: a script that merely
 * logs and returns exits under `bun` and lingers under `bun --watch`. That is exactly what
 * a watcher is for, and it is wrong once we have been asked to stop. `turbo` is waiting on
 * this task to end, so a server that had shut down but never exited is a `dev` task that
 * never finishes: what the operator sees is `turbo` re-printing `1 task shutting down`
 * until a second `Ctrl+C` makes it force-kill us. The hang was a completed shutdown that
 * nobody had exited.
 *
 * Unconditional rather than `if (watching)`, because there is nothing to detect and nothing
 * to lose: under plain `bun` the process was going to exit here anyway, and this only says
 * so. `0` because arriving here *is* the successful path — the only way out of the race
 * above is a signal we asked for or a boot that failed, and a failed boot exits or throws
 * just above rather than reaching this line.
 */
console.log("bit control plane: stopped");
await closeErrorReporting();
process.exit(0);

/** Re-exported so the entrypoint's own dependencies are visible to a reader. */
export type { ObservationStore };
