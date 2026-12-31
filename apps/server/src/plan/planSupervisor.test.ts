/**
 * Real-SQLite tests for the detached planner round.
 *
 * The suite `run/supervisor.test.ts` is for an attempt, read for a round, and the claims
 * are the ones that are *different* rather than a second pass over the ones that are not:
 *
 * 1. **A start returns before the round finishes**, and what it returns is a round that is
 *    already durable, sessioned, credentialed and prompted.
 * 2. **One round per goal, claimed before the fork.** Two starts in the same tick: one
 *    wins and the other is refused naming the round that holds the goal. This is the half
 *    `openRound`'s own check cannot make, because both fibers would be past it.
 * 3. **A refusal leaves nothing behind.** No goal claimed, and no row that says `running`.
 * 4. **Stop settles, revokes, unregisters and frees the goal** — all four read back from
 *    the row, the credential registry and the harness recorder rather than taken from the
 *    response.
 * 5. **Shutdown settles a round in flight**, read off the file after the runtime is gone.
 * 6. **The session is created in the planning directory**, which is not the workspace.
 * 7. **The lineage** is opened by a goal's first round and continued by its second.
 *
 * The sweep's side of this — a round a dead process left `running`, reconciled to
 * `uncertain` with the goal freed — is in `recovery/reconcile.test.ts`, beside the attempt
 * sweep it is a sibling of.
 *
 * ## The harness is a fake, and the fake is the point
 *
 * What is under test is everything *around* the agent: what is claimed where, what the
 * round row says afterwards, which credential still resolves, which directory the session
 * was opened in. A real harness would make each of those wait on a model and a provider
 * login, and would make "the harness cannot answer" a state a test could not produce on
 * demand. What is **not** faked: the fleet, the target database, the credential registry,
 * `harness/roleDirectory.ts`'s `roleDirectory`, and the supervisor itself. The round rows
 * these tests read are rows in a file on disk, which is why this suite is part of
 * `test:persistence`.
 */
import type { SessionPermissions } from "@bit/prompts";
import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  ManagedRuntime,
  Redacted,
  Stream,
  type Duration,
} from "effect";
import { reportingProbe } from "../errors/fixtures/reportingProbe";
import {
  MAIN_AGENT_DEFINITION_ID,
  STAGE_BUTLER_STOPPED,
  STAGE_FORCE_STOPPED,
  STAGE_NOT_NEEDED,
  butlerDidNotFinish,
} from "@bit/contracts";

import {
  AgentHarness,
  type HarnessNarration,
  type TerminalOutcome,
} from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import { InstanceId } from "../harness/identity";
import { HarnessResolver } from "../harness/resolver";
import { STUB_INSTANCE, stubHarness } from "../harness/stubHarness";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { ObservationStore, operatorScope } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { projectEvent } from "../run/liveTranscript";
import { RunNarrations, type RunNarration } from "../run/narration";
import { WorkerEndpoints } from "../run/supervisor";
import { WorkerActivity, makeWorkerActivity } from "../run/workerActivity";
import { BitSkills } from "../skills/skillStore";
import {
  GoalBriefingTooLarge,
  buildGoalBriefing,
} from "../briefing/goalBriefing";
import {
  PlanSupervisor,
  openingKindFor,
  roundStopReport,
  waitingWhyOf,
  type PlanInput,
  type PlanRefused,
} from "./planSupervisor";
import { BIT_WORKER_SKILLS } from "../skills/catalogue";
import {
  builtInRoundMessage as assembleRoundPrompt,
  roundMessageOverhead as roundPromptOverhead,
  untagged,
} from "@bit/prompts";
import {
  FACTS_HEADING,
  renderScopeBlock,
  BUTLER_UNFINISHED_LINE,
  roundOpeningSection,
  sessionPermissions,
  taskReadyMessage,
} from "@bit/prompts";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { bodiesBlock, idsOut } from "../fixture/factBodies";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newScratch = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "bit-plan-"));
  directories.push(directory);
  return directory;
};

/* ── The fake harness ────────────────────────────────────────────────────────── */

/** What one scripted session does, and what a test can watch it do. */
interface Script {
  /** Resolved by the test to let the long poll return. Fail it to break the poll. */
  readonly settle: Deferred.Deferred<void, HarnessTransportError>;
  /** Entries the narration stream emits, then it stays open until interrupted. */
  readonly narration: readonly HarnessNarration[];
  /** What `session.get` answers. `undefined` is "no outcome on the session". */
  readonly status: TerminalOutcome | undefined;
  /** When true, `session.get` fails: the harness cannot be asked at all. */
  readonly statusUnreachable?: boolean;
  /** When true, `prompt` fails, so the round is never watched. */
  readonly promptFails?: boolean;
  /**
   * When true, a **steer** fails while the opening prompt still succeeds.
   *
   * Separate from {@link promptFails}, which refuses both: a steer the harness will not
   * take is a state the round survives — it is live, it has a turn, and the directive
   * simply did not land — and the settlement afterwards is the thing under test.
   */
  readonly steerFails?: boolean;
  /**
   * When set, a **steer** into this session parks until it is resolved.
   *
   * The only way to drive the race DECISIONS.md §24.1 consequence 5 is about: a steer that
   * is already inside the supervisor's permit while a settlement arrives. Without a way to
   * hold the delivery open, the two can only be fired in sequence and the ordering claim is
   * untestable.
   */
  readonly steerGate?: Deferred.Deferred<void> | undefined;
  /** Resolved by the fake the moment a steer reaches it, before it parks on the gate. */
  readonly steerEntered?: Deferred.Deferred<void> | undefined;
}

interface Recorder {
  /**
   * Every call the supervisor made, in order, as `kind:detail`.
   *
   * One ordered list rather than a field per call, because the **order** is half of what
   * this suite asserts: the session before the registration,
   * the registration before the prompt. Separate arrays could each be right while the
   * sequence between them was wrong.
   */
  readonly order: string[];
  readonly registrations: { name: string; url: string; bearer: string }[];
  /**
   * The text of every prompt sent, kept out of {@link order}.
   *
   * The prompt is a rendered goal briefing inside the round's framing, so it is thousands
   * of characters. In `order` it would make the sequence assertion unreadable and would
   * turn a test about *when* the prompt was sent into one about its wording.
   */
  readonly prompts: string[];
  /**
   * Every steer the supervisor delivered, with its urgency and derived message id.
   *
   * Separate from {@link prompts} because the two have different recovery rules at the
   * seam — an opening prompt is never resubmitted and a steer may be retried under the
   * same id — and a suite that could not tell them apart could not assert either.
   */
  readonly steers: {
    sessionId: string;
    text: string;
    urgency: "queued" | "preemptive" | "next_step";
    messageId: string;
  }[];
  readonly unregistrations: { sessionId: string; name: string }[];
  readonly interrupts: string[];
  /** The `parentSessionId` each `createSession` was handed, so lineage is checkable. */
  readonly parents: (string | undefined)[];
  /** The `permissions` each `createSession` was handed (slice 6b). */
  readonly permissions: (SessionPermissions | undefined)[];
  /** The names of the skills each `createSession` was handed (thin briefing 9). */
  readonly skills: (readonly string[] | undefined)[];
  /** The `systemPrompt` each `createSession` was handed: its persona and role protocol. */
  readonly systemPrompts: (string | undefined)[];
  readonly ended: string[];
  readonly options: (readonly { id: string; value: string }[] | undefined)[];
}

/**
 * A refusal narrowed to `PlanRefused`.
 *
 * `start`'s error channel is `PlanRefused | GoalBriefingTooLarge`: a goal briefing over
 * the ceiling is refused with the two numbers on it rather than flattened into a reason
 * that has nowhere to put them. Every assertion below but the ceiling's own is about the
 * first, so this narrows in one place and throws loudly on the other rather than every
 * site carrying its own tag check.
 */
const planRefused = (
  failure: PlanRefused | GoalBriefingTooLarge,
): PlanRefused => {
  if (failure._tag !== "PlanRefused") {
    throw new Error(
      `expected a PlanRefused, got ${failure._tag}: ${failure.message}`,
    );
  }
  return failure;
};

/**
 * bit's skills as a stub that names one skill after the role it was asked for, then the
 * operator's skills it was asked to hand that session (findings loop F3), by name.
 */
const skillsByRole = BitSkills.of({
  ensure: Effect.succeed([]),
  forRole: (role, target) =>
    Effect.succeed([
      {
        name: `for-${role}`,
        pluginDir: `/skills/for-${role}`,
        skillDir: `/skills/for-${role}/skills/for-${role}`,
      },
      ...(target?.names ?? []).map((name) => ({
        name,
        pluginDir: `/target-skills/${target?.targetId ?? ""}/${target?.role ?? ""}/${name}`,
        skillDir: `/target-skills/${target?.targetId ?? ""}/${target?.role ?? ""}/${name}/skills/${name}`,
      })),
    ]),
});

const emptyRecorder = (): Recorder => ({
  order: [],
  registrations: [],
  prompts: [],
  steers: [],
  unregistrations: [],
  interrupts: [],
  parents: [],
  permissions: [],
  skills: [],
  systemPrompts: [],
  ended: [],
  options: [],
});

const transport = (operation: string, detail: string) =>
  new HarnessTransportError({
    operation,
    status: undefined,
    tag: "TestError",
    detail,
    cause: detail,
  });

/**
 * Failures to inject into the steps *after* the round row is written.
 *
 * A count rather than a flag, because the tests that need one need the **first** call to
 * fail and a later call to succeed: the claim being asserted is that the goal takes another
 * round afterwards, and a fault that applied to every call could not tell "the goal was
 * freed" from "the second attempt failed the same way".
 */
interface Faults {
  /** How many `createSession` calls fail with a transport error before one succeeds. */
  readonly createSession?: number;
  /**
   * How many `createSession` calls **die** before one succeeds.
   *
   * A defect, not a typed failure, and the distinction is the whole point of the test that
   * uses it: `Effect.result` absorbs the second and not the first, so a defect used to
   * reach the finalizer with `ending` still at its `stopped` default and be written down as
   * `interrupted`.
   */
  readonly createDefect?: number;
  /**
   * Parks the `at`-th `createSession` call (1-based) until `gate` resolves, after
   * resolving `entered`. Fix 2's late steer: the main agent's opening is built, its session
   * not yet open, so a steer then is queued and must reach it once it is prompted.
   */
  readonly parkCreate?: {
    readonly at: number;
    readonly entered: Deferred.Deferred<void>;
    readonly gate: Deferred.Deferred<void>;
  };
  /**
   * Parks the `at`-th `registerMcpServer` call (1-based) the same way, after recording the
   * registration (its bearer included). ST3c fix 1, RV-B1: Stop butler while the butler's
   * tools are being registered.
   */
  readonly parkRegister?: {
    readonly at: number;
    readonly entered: Deferred.Deferred<void>;
    readonly gate: Deferred.Deferred<void>;
  };
}

const fakeClient = (
  scriptFor: (sessionId: string) => Script,
  recorder: Recorder,
  faults: Faults = {},
): Layer.Layer<AgentHarness> => {
  let createDefects = faults.createDefect ?? 0;
  let createFailures = faults.createSession ?? 0;
  /**
   * The sessions this fake actually created.
   *
   * `sessionStatus` answers from the script only for these. Without it the fake would
   * cheerfully report an outcome for a session `createSession` had just refused to make,
   * which is the one answer a real harness certainly does not give — it 404s — and it
   * would have let a strand test pass for the wrong reason.
   */
  const created = new Set<string>();
  let creates = 0;
  let registers = 0;
  return Layer.succeed(
    AgentHarness,
    stubHarness({
      createSession: (input) =>
        Effect.suspend(() => {
          creates += 1;
          const park = faults.parkCreate;
          if (park !== undefined && park.at === creates) {
            return Effect.andThen(
              Effect.andThen(
                Deferred.succeed(park.entered, undefined),
                Deferred.await(park.gate),
              ),
              Effect.sync(() => {
                const id = input.sessionId ?? "ses_chosen_by_harness";
                created.add(id);
                return { id };
              }),
            );
          }
          if (createDefects > 0) {
            createDefects -= 1;
            // `die`, not `fail`: this is the shape of a bug in a seam — a thrown
            // `TypeError`, a broken invariant — rather than an outcome the supervisor
            // declared it could receive.
            return Effect.die(new Error("scripted: the harness has a bug"));
          }
          if (createFailures > 0) {
            createFailures -= 1;
            return Effect.fail(
              transport(
                "session.create",
                "scripted: the harness is unreachable",
              ),
            );
          }
          const id = input.sessionId ?? "ses_chosen_by_harness";
          created.add(id);
          recorder.order.push(`create:${input.directory}`);
          recorder.parents.push(input.parentSessionId);
          recorder.permissions.push(input.permissions);
          recorder.skills.push(input.skills?.map((skill) => skill.name));
          recorder.systemPrompts.push(input.systemPrompt);
          recorder.options.push(input.options);
          return Effect.succeed({ id });
        }),
      registerMcpServer: (_sessionId, name, config) =>
        Effect.andThen(
          Effect.sync(() => {
            registers += 1;
            recorder.order.push(`register:${name}`);
            recorder.registrations.push({
              name,
              url: config.url,
              bearer: Redacted.value(
                config.headers["authorization"] ?? Redacted.make(""),
              ),
            });
          }),
          Effect.suspend(() => {
            const park = faults.parkRegister;
            return park !== undefined && park.at === registers
              ? Effect.andThen(
                  Deferred.succeed(park.entered, undefined),
                  Deferred.await(park.gate),
                )
              : Effect.void;
          }),
        ),
      unregisterMcpServer: (sessionId, name) =>
        Effect.sync(() => {
          recorder.unregistrations.push({ sessionId, name });
        }),
      prompt: (sessionId, text, delivery = { _tag: "open" as const }) =>
        scriptFor(sessionId).promptFails === true
          ? Effect.fail(transport("session.prompt", "the harness refused it"))
          : delivery._tag === "steer"
            ? Effect.gen(function* () {
                const script = scriptFor(sessionId);
                if (script.steerFails === true) {
                  return yield* Effect.fail(
                    transport(
                      "session.prompt",
                      "the harness would not take it",
                    ),
                  );
                }
                if (script.steerEntered !== undefined) {
                  yield* Deferred.succeed(script.steerEntered, undefined);
                }
                // Parked inside the supervisor's permit, which is the whole point: a
                // settlement arriving now has to wait behind this rather than race it.
                if (script.steerGate !== undefined) {
                  yield* Deferred.await(script.steerGate);
                }
                // In `order` as well as in `steers`, so a test can assert that the
                // settlement's interrupt came *after* the delivery rather than merely that
                // both happened.
                recorder.order.push("steer");
                recorder.steers.push({
                  sessionId,
                  text,
                  urgency: delivery.urgency,
                  messageId: delivery.messageId,
                });
                return { delivered: true };
              })
            : Effect.sync(() => {
                // The text is recorded separately from the order, because the prompt is
                // a rendered goal briefing wrapped in the round's framing — thousands of
                // characters — and an order assertion carrying it would be unreadable and
                // would be about the wording rather than the sequence.
                recorder.order.push("prompt");
                recorder.prompts.push(text);
                return { delivered: true };
              }),
      waitForIdle: (sessionId) => Deferred.await(scriptFor(sessionId).settle),
      sessionStatus: (sessionId) => {
        if (!created.has(sessionId)) {
          return Effect.fail(
            transport(
              "session.get",
              `no session ${sessionId} was ever created`,
            ),
          );
        }
        const script = scriptFor(sessionId);
        return script.statusUnreachable === true
          ? Effect.fail(transport("session.get", "the harness is unreachable"))
          : Effect.succeed(
              // `idle` either way: a supervisor asks this at settlement, after
              // `waitForIdle` has returned, so the session it asks about is never mid-turn.
              // A script with no status is a harness that stated no outcome, which is the
              // `uncertain` path — not a live turn.
              script.status === undefined
                ? { activity: "idle" as const }
                : { activity: "idle" as const, outcome: script.status },
            );
      },
      endSession: (session) =>
        Effect.sync(() => {
          recorder.ended.push(session.id);
        }),
      interruptSession: (sessionId) =>
        Effect.andThen(
          Effect.sync(() => {
            recorder.order.push("interrupt");
            recorder.interrupts.push(sessionId);
          }),
          Effect.succeed(true),
        ),
      sessionEvents: (sessionId) =>
        // Stays open after the scripted entries, like a real subscription does: it ends
        // when the consuming fiber is interrupted and not before.
        Stream.concat(
          Stream.fromIterable(scriptFor(sessionId).narration),
          Stream.never,
        ),
    }),
  );
};

/** The scripts a test wires in, with a settle gate per session created on demand. */
const scripts = (defaults: Omit<Script, "settle">) => {
  const held = new Map<string, Script>();
  const scriptFor = (sessionId: string): Script => {
    const existing = held.get(sessionId);
    if (existing !== undefined) return existing;
    const made: Script = {
      ...defaults,
      settle: Deferred.makeUnsafe<void, HarnessTransportError>(),
    };
    held.set(sessionId, made);
    return made;
  };
  /** Lets the long poll for one session return. Keyed, never by iteration: see below. */
  const release = (sessionId: string | null): Effect.Effect<void> =>
    sessionId === null
      ? Effect.void
      : Effect.asVoid(Deferred.succeed(scriptFor(sessionId).settle, undefined));
  /**
   * Lets every poll the supervisor has actually opened return.
   *
   * Only for teardown, where the point is to let a runtime close without interrupting a
   * live round — not to drive a settlement a test then asserts on. Iterating is safe here
   * precisely because nothing is waiting on the result.
   */
  const releaseAll = (): Effect.Effect<void> =>
    Effect.forEach(
      [...held.values()],
      (script) => Deferred.succeed(script.settle, undefined),
      { discard: true },
    );
  return { scriptFor, held, release, releaseAll };
};

/* ── The world under test ────────────────────────────────────────────────────── */

const TARGET = "alpha";

/**
 * A fleet with one target registered and swept, and a plan supervisor over it.
 *
 * A real `FleetStore`, because the planning directory this suite is about is laid out by
 * the registry and by nothing else — a resolver holding a path would be the one thing the
 * slice-3 boundary exists to prevent.
 */
const world = (
  scriptFor: (sessionId: string) => Script,
  recorder: Recorder,
  options?: {
    readonly askTimeout?: Duration.Input | undefined;
    readonly budget?: number | undefined;
    /** A resolver that is not the one harness in context, for the refusal paths. */
    readonly resolver?: Layer.Layer<HarnessResolver> | undefined;
    /** Failures to inject into the steps after the row is written. See {@link Faults}. */
    readonly faults?: Faults | undefined;
    /**
     * A running-worker registry given to the supervisor's layer only, as the composition
     * root gives it — never to the fiber that calls `start` (goal-loop slice 5a).
     */
    readonly activity?: WorkerActivity["Service"] | undefined;
    /** bit's skills, given to the supervisor's layer only, as the composition root does. */
    readonly skills?: BitSkills["Service"] | undefined;
    /** A logger installed beside the world's own, as `main.ts` installs the reporter's. */
    readonly logger?: Logger.Logger<unknown, void> | undefined;
  },
) => {
  const scratch = newScratch();
  const root = join(scratch, "fleet");
  // Outside the fleet root, like a real engagement's folder: the containment check in
  // `roleDirectory` refuses a planning directory inside the workspace, and a test
  // whose workspace *was* the fleet root would be asserting against a layout nobody has.
  const workspace = join(scratch, "work");
  mkdirSync(workspace, { recursive: true });

  const fleet = FleetStore.layer(fleetRootsAt(root));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const credentials = McpCredentials.layer;
  /**
   * The real counter, not a stub.
   *
   * The supervisor reads it at settlement to say whether a round reached its tool surface,
   * and a stub returning a fixed number would make that assertion about the stub. This is
   * the same service the MCP middleware increments in production, and a test drives it the
   * way the middleware does — by calling `increment` for the round's own caller scope.
   */
  const calls = McpCallCounter.layer;
  /**
   * The real narration bus, merged in rather than hidden under the supervisor.
   *
   * A round publishes its narration onto this (slice 8's planner chat is the subscriber),
   * and a test that wanted to assert the publishing had to be able to subscribe to the same
   * instance. `Layer.provide` would have made it the supervisor's private dependency, which
   * is the shape that let the attempt supervisor's bus be a publisher with no reachable
   * subscriber.
   */
  const narrations = RunNarrations.layer;
  /**
   * Every log line this world wrote, so a test can assert on one.
   *
   * The only way to check a claim whose whole content *is* a log line — the settlement's
   * report that it could not read its own round, which was previously discarded in silence.
   * `mergeWithExisting` is deliberately off: the suite's output is noisy enough without
   * every line twice, and nothing here asserts on the console.
   */
  const logged: { level: string; message: string }[] = [];
  const logging = Logger.layer([
    Logger.make<unknown, void>((entry) => {
      logged.push({
        level: String(entry.logLevel),
        message: Array.isArray(entry.message)
          ? entry.message.map((part) => String(part)).join(" ")
          : String(entry.message),
      });
    }),
    ...(options?.logger === undefined ? [] : [options.logger]),
  ]);
  const layer = Layer.mergeAll(
    logging,
    fleet,
    stores,
    credentials,
    calls,
    narrations,
    PlanSupervisor.layerWith({
      ...(options?.askTimeout === undefined
        ? {}
        : { askTimeout: options.askTimeout }),
      ...(options?.budget === undefined ? {} : { budget: options.budget }),
    }).pipe(
      Layer.provide(logging),
      Layer.provide(
        options?.activity === undefined
          ? Layer.empty
          : Layer.succeed(WorkerActivity, options.activity),
      ),
      Layer.provide(
        options?.skills === undefined
          ? Layer.empty
          : Layer.succeed(BitSkills, options.skills),
      ),
      Layer.provide(options?.resolver ?? HarnessResolver.single),
      Layer.provide(fakeClient(scriptFor, recorder, options?.faults ?? {})),
      Layer.provide(stores),
      Layer.provide(fleet),
      Layer.provide(credentials),
      Layer.provide(calls),
      Layer.provide(narrations),
      Layer.provide(
        Layer.succeed(
          WorkerEndpoints,
          WorkerEndpoints.of({
            urls: Effect.succeed({
              mcp: "http://127.0.0.1:9/api/v1/mcp",
              plannerMcp: "http://127.0.0.1:9/api/v1/planner/mcp",
              fallbackMcp: "http://127.0.0.1:9/api/v1/fallback/mcp",
              evaluatorMcp: "http://127.0.0.1:9/api/v1/evaluator/mcp",
              workerEvaluatorMcp:
                "http://127.0.0.1:9/api/v1/worker-evaluator/mcp",
              challengerMcp: "http://127.0.0.1:9/api/v1/challenger/mcp",
              butlerMcp: "http://127.0.0.1:9/api/v1/butler/mcp",
              triagerMcp: "http://127.0.0.1:9/api/v1/triager/mcp",
              reviewerMcp: "http://127.0.0.1:9/api/v1/reviewer/mcp",
              goalMcp: "http://127.0.0.1:9/api/v1/goal/mcp",
              importerMcp: "http://127.0.0.1:9/api/v1/importer/mcp",
            }),
          }),
        ),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const ready = runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      yield* registry.register({
        targetId: TARGET,
        name: TARGET,
        scopeNote: "the local fixture only",
        workspacePath: workspace,
      });
      yield* registry.migrateFleet();
      yield* seedEveryTargetsTestAgents;
    }).pipe(Effect.orDie),
  );
  /**
   * The credential registry as a value, so a test can read it after `dispose()`.
   *
   * The service is a closure over a plain `Map`, so `resolve` keeps answering once the
   * layer's scope is gone — which is the only way to assert that a shutdown revoked what
   * it was supposed to.
   */
  const registry = runtime.runPromise(Effect.map(McpCredentials, (it) => it));
  return { root, workspace, runtime, ready, registry, logged };
};

/** A goal, made the way an operator makes one, and the round input that names it. */
const goal = (
  root: string,
  workspace: string,
  goalId: string,
  objective = "Work out whether the login limiter can be bypassed.",
) =>
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    yield* withTargetStore(stores, TARGET, (store) =>
      openStartedGoal(
        store,
        { callerScope: operatorScope(TARGET), targetId: TARGET },
        {
          operationId: `op_${goalId}`,
          goalId,
          title: objective,
        },
      ),
    ).pipe(Effect.orDie);
    return {
      targetId: TARGET,
      goalId,
      workspace,
      title: `bit planner: ${goalId}`,
    } satisfies PlanInput;
  });

/** One target's rows, read straight off the file after the runtime is gone. */
const readAfterShutdown = (root: string) => {
  const database = new Database(join(root, "targets", TARGET, "hunt.sqlite"), {
    readonly: true,
  });
  try {
    return {
      rounds: database
        .query<
          {
            id: string;
            goal_id: string;
            status: string;
            write_fence: number;
            budget: number;
            disposition: string | null;
            ended_at: number | null;
            started_at: number;
            started_at_sequence: number;
            briefed_at: number | null;
            briefed_at_sequence: number | null;
          },
          []
        >(
          "SELECT id, goal_id, status, write_fence, budget, disposition, ended_at, started_at, started_at_sequence, briefed_at, briefed_at_sequence FROM planner_rounds ORDER BY started_at",
        )
        .all(),
      events: database
        .query<{ kind: string; subject_id: string; payload: string }, []>(
          "SELECT kind, subject_id, payload FROM events WHERE kind LIKE 'plan.round.%' ORDER BY sequence",
        )
        .all(),
      lineages: database
        .query<{ goal_id: string; harness_session_id: string }, []>(
          "SELECT goal_id, harness_session_id FROM planner_lineages",
        )
        .all(),
      stages: database
        .query<{ status: string; failure: string | null }, []>(
          "SELECT status, failure FROM round_stages WHERE kind <> 'butler' ORDER BY round_id, stage",
        )
        .all(),
      /** Each round's butler row (surface tree ST3b-1), which the chain's rows leave out. */
      butlers: database
        .query<{ status: string; failure: string | null }, []>(
          "SELECT status, failure FROM round_stages WHERE kind = 'butler' ORDER BY round_id",
        )
        .all(),
      steers: database
        .query<
          { message_id: string; state: string; reason: string | null },
          []
        >(
          "SELECT message_id, state, reason FROM round_steers ORDER BY queued_at",
        )
        .all(),
      steerEvents: database
        .query<{ kind: string; payload: string }, []>(
          "SELECT kind, payload FROM events WHERE kind LIKE 'plan.round.steer%' ORDER BY sequence",
        )
        .all(),
    };
  } finally {
    database.close();
  }
};

/* ── The steer queue (slice 4a, fix 2) ──────────────────────────────────────── */

/**
 * A round's **chain** stages: its challengers and its main agent. The butler's row — stage
 * 0, which a round with nothing running and no note waiting skips as it opens (surface tree
 * ST3b-1) — is left out, so the chain's tests read the chain; the butler's own tests read
 * `store.roundStages`.
 */
const chainStagesOf = (store: ObservationStore["Service"], roundId: string) =>
  Effect.map(store["roundStages"](roundId), (stages) =>
    stages.filter((stage) => stage.kind !== "butler"),
  );

/**
 * One worker running on a goal, as the registry and the record hold it: what makes a
 * round's butler run, and what its inbox lists.
 */
const seedRunningWorker = (
  activity: WorkerActivity["Service"],
  goalId: string,
  suffix = "running",
) =>
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    yield* withTargetStore(stores, TARGET, (store) =>
      store.seedAttempt({
        targetId: TARGET,
        goalId,
        goal: "Work out whether the login limiter can be bypassed.",
        intentId: `int_${suffix}`,
        question: "Does the limiter reset on a new window?",
        attemptId: `att_${suffix}`,
        workerId: "wk",
        harnessInstanceId: "claude-code",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: `ses_${suffix}`,
      }),
    );
    yield* activity.begin({
      attemptId: `att_${suffix}`,
      targetId: TARGET,
      goalId,
      intentId: `int_${suffix}`,
      startedAt: Date.now(),
    });
    yield* activity.toolCall(`att_${suffix}`, "http_request: GET /login");
  }).pipe(Effect.orDie);

/** Runs one read or write on the test target's store. */
const onStore = <A, E>(
  body: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(TargetStores, (stores) =>
    withTargetStore(stores, TARGET, body),
  ).pipe(Effect.orDie);

/** Puts one challenger before the main agent in a goal's chain. */
const withOneChallenger = (goalId: string) =>
  onStore((store) =>
    Effect.flatMap(store.goalSettings(goalId), (stored) =>
      store.saveGoalSettings(
        goalId,
        {
          ...stored.settings,
          plannerChain: [
            {
              definitionId: "challenger",
              brief: "Draft.",
              pill: { harness: null, model: null, thinking: null },
            },
            ...stored.settings.plannerChain,
          ],
        },
        stored.version,
      ),
    ),
  );

/**
 * A round's queued steers as `message:state:reason`, the steer events' kinds in order, and
 * what the goal chat shows for each (the live transcript's projection of the event).
 */
const steerRecord = (roundId: string) =>
  onStore((store) =>
    Effect.map(
      Effect.all({
        steers: store.roundSteers(roundId),
        events: store.eventsAfter(),
      }),
      ({ steers, events }) => {
        const mine = events.filter(
          (event) =>
            event.kind.startsWith("plan.round.steer") &&
            event.subjectId === roundId,
        );
        return {
          rows: steers.map(
            (steer) =>
              `${steer.messageId}:${steer.state}:${steer.reason ?? "-"}`,
          ),
          kinds: mine.map((event) => event.kind),
          chat: mine.map((event) => projectEvent(event)),
        };
      },
    ),
  );

/* ── Small waits on state, rather than on the clock ──────────────────────────── */

/**
 * Polls one effect until a predicate holds.
 *
 * `run/supervisor.test.ts`'s helper, for its reason: what is being waited for is a
 * *consequence* of a fiber the test does not own — a round's finalizer finishing — and
 * there is no handle to await. Bounded, so a broken expectation fails the test instead of
 * hanging the suite.
 */
const waitFor = <A, R>(
  read: Effect.Effect<A, never, R>,
  holds: (value: A) => boolean,
  attempts = 400,
): Effect.Effect<A, never, R> =>
  Effect.gen(function* () {
    for (let index = 0; index < attempts; index += 1) {
      const value = yield* read;
      if (holds(value)) return value;
      yield* Effect.sleep("5 millis");
    }
    return yield* read;
  });

/**
 * Waits until one round's **row** has left `running`.
 *
 * The row rather than `running`, deliberately. The finalizer removes its entry from the
 * in-memory map and releases the goal *before* it writes the settlement, so a barrier on
 * `PlanSupervisor.running` would be satisfied while the write was still in flight — and
 * every assertion after it would be racing a transaction. Waiting on the row is therefore
 * also the stronger barrier: by the time it holds, the claim is already back.
 */
/**
 * Waits until this target holds **no** round row that says `running`.
 *
 * The barrier for a start that was *refused* after its row was written: the caller never
 * learns the round id, because the refusal is all it gets, so there is nothing to name in
 * {@link awaitSettled}. It reads through `roundsLeftRunning`, which is the same statement
 * the startup sweep uses — so this also runs that SQL against a real file from this suite.
 */
const awaitNoRunningRound = (): Effect.Effect<void, never, TargetStores> =>
  Effect.asVoid(
    waitFor(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          store.roundsLeftRunning(),
        ).pipe(Effect.orDie),
      ),
      (rows) => rows.length === 0,
    ),
  );

const awaitSettled = (
  roundId: string,
): Effect.Effect<void, never, TargetStores> =>
  Effect.asVoid(
    waitFor(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          store.loadRound(roundId),
        ).pipe(Effect.orDie),
      ),
      (row) => row !== undefined && row.status !== "running",
    ),
  );

/**
 * What a goal's first round's main agent was given (goal port slice F): its opening as its
 * role protocol, in its system prompt, and its brief as its task — recorded together on the
 * stage row as the stage's message. Its first user message is only the trigger.
 */
const stagePromptOf = (
  runtime: {
    runPromise: <A, E>(effect: Effect.Effect<A, E, TargetStores>) => Promise<A>;
  },
  goalId: string,
) =>
  runtime.runPromise(
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, TARGET, (store) =>
        Effect.gen(function* () {
          const rounds = yield* store.roundsForGoal(goalId);
          const round = rounds.at(-1);
          return round === undefined
            ? ""
            : ((yield* store.stageMessage(round.roundId, 1)) ?? "");
        }),
      ),
    ).pipe(Effect.orDie),
  );

/* ── The prompt, and the ceiling that refuses a round before it starts ───────── */

/**
 * What a Plan next round's opening is on a goal's first round (slice 6c): the "what changed"
 * block alone, with nothing in it. Part of bit's framing, so part of the overhead.
 */
// A Plan next round leads with why it started (goal port D1), then what changed.
const FIRST_ROUND_OPENING = roundOpeningSection(undefined, {
  startedBy: "plan_next",
  whatChanged: {
    sinceRound: null,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  },
  runningCount: 0,
});

describe("the prompt a round is opened with", () => {
  test("every round says why it started: a Plan next round's task leads with it, then what changed (goal port D1, 6c §6)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 4,
    });
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_why");
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );
    const prompt = await stagePromptOf(runtime, "goal_why");
    expect(prompt).toContain(
      "WHY THIS ROUND STARTED: the operator asked for it (Plan next).",
    );
    expect(prompt.indexOf("WHY THIS ROUND STARTED")).toBeLessThan(
      prompt.indexOf("WHAT CHANGED SINCE THE GOAL BEGAN"),
    );
  });

  test("a heartbeat round with nothing running but an open intent waiting gets the waiting opening, saying why it waits (goal port D1)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 4,
    });
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_wait");
        const stores = yield* TargetStores;
        yield* withTargetStore(stores, TARGET, (store) =>
          Effect.gen(function* () {
            const host = {
              callerScope: operatorScope(TARGET),
              targetId: TARGET,
            };
            yield* store.addIntent(host, {
              operationId: "op_wait_intent",
              goalId: "goal_wait",
              intentId: "int_wait",
              question: "Can SAVE10 be redeemed twice?",
              anchorObservationIds: [],
              addressesDimension: null,
            });
            const current = yield* store.goalSettings("goal_wait");
            yield* store.saveGoalSettings(
              "goal_wait",
              { ...current.settings, planAutomatically: false },
              current.version,
            );
          }),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        return yield* planner.start({
          ...input,
          trigger: { startedBy: "heartbeat" },
        });
      }).pipe(Effect.orDie),
    );
    const prompt = await stagePromptOf(runtime, "goal_wait");
    expect(prompt).toContain(
      "Nothing of this goal is running, but 1 open intent(s) wait to start:\nPlan automatically is off for this goal, so they wait for the operator's Run.",
    );
    expect(prompt).not.toContain("Review Running now first");
    expect(prompt).not.toContain("Nothing is running and nothing is waiting");
  });

  test("the heartbeat's opening: supervision while work runs, waiting while only open intents wait, the stall when nothing does (goal port D1)", () => {
    expect(
      openingKindFor("heartbeat", { claimed: 1, running: 0, waiting: 2 }),
    ).toBe("supervision");
    expect(
      openingKindFor("heartbeat", { claimed: 0, running: 1, waiting: 0 }),
    ).toBe("supervision");
    expect(
      openingKindFor("heartbeat", { claimed: 0, running: 0, waiting: 1 }),
    ).toBe("waiting");
    expect(
      openingKindFor("heartbeat", { claimed: 0, running: 0, waiting: 0 }),
    ).toBe("stalled");
    expect(
      openingKindFor("plan_next", { claimed: 0, running: 0, waiting: 1 }),
    ).toBeUndefined();
    expect(
      waitingWhyOf({ planAutomatically: true, targetBusy: 1, targetMax: 1 }),
    ).toContain(`the target's "Run at most (whole target)" (1) is reached`);
    expect(
      waitingWhyOf({ planAutomatically: true, targetBusy: 0, targetMax: 1 }),
    ).toBe("they start at the next dispatch check that has room");
  });

  test("a challenger's briefing opens with why and what changed, without the main agent's trigger instructions (goal port G2)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 4,
    });
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_ch_why");
        yield* withOneChallenger("goal_ch_why");
        yield* onStore((store) =>
          Effect.gen(function* () {
            yield* store.addIntent(
              { callerScope: operatorScope(TARGET), targetId: TARGET },
              {
                operationId: "op_ch_wait",
                goalId: "goal_ch_why",
                intentId: "int_ch_wait",
                question: "Can SAVE10 be redeemed twice?",
                anchorObservationIds: [],
                addressesDimension: null,
              },
            );
            const current = yield* store.goalSettings("goal_ch_why");
            yield* store.saveGoalSettings(
              "goal_ch_why",
              { ...current.settings, planAutomatically: false },
              current.version,
            );
          }),
        );
        const planner = yield* PlanSupervisor;
        return yield* planner.start({
          ...input,
          trigger: { startedBy: "heartbeat" },
        });
      }).pipe(Effect.orDie),
    );
    // Stage 1 is the challenger: its briefing says why, and not what the main agent is
    // asked to do about a waiting intent.
    const prompt = await stagePromptOf(runtime, "goal_ch_why");
    expect(prompt).toContain('kind="planner-challenger"');
    expect(prompt).toContain(
      "WHY THIS ROUND STARTED: the goal's heartbeat came due.",
    );
    expect(prompt).not.toContain("open intent(s) wait to start");
    expect(
      prompt.indexOf("## Why this round started and what changed"),
    ).toBeLessThan(prompt.indexOf("## Open questions carried forward"));
  });

  test("carries the goal briefing verbatim, and reports both lengths", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 4,
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_prompt");
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );

    expect(recorder.prompts).toHaveLength(1);
    // The trigger is its first message; what it was given is its stage's message.
    expect(recorder.prompts[0]).toBe(taskReadyMessage("planner-round"));
    const prompt = await stagePromptOf(runtime, "goal_prompt");

    // The briefing is pasted in whole and nothing is inserted into it, which is what lets
    // the briefing panel claim it shows the same bytes the planner gets.
    const briefing = await runtime.runPromise(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          // The round's opening is the briefing's first section (goal port G2).
          buildGoalBriefing("goal_prompt", undefined, {
            opening: FIRST_ROUND_OPENING,
          }).pipe(Effect.provideService(ObservationStore, store)),
        ),
      ).pipe(Effect.orDie),
    );
    expect(untagged(prompt).endsWith(briefing.rendered)).toBe(true);
    expect(prompt).toContain(
      "Work out whether the login limiter can be bypassed.",
    );

    // **`sizeChars` bounds the briefing, not the prompt**, and the two numbers say so
    // rather than leaving it to be inferred. The difference is exactly the framing, which
    // is what `roundPromptOverhead` computes.
    expect(started.briefingChars).toBe(briefing.rendered.length);
    expect(started.promptChars).toBe(prompt.length);
    expect(started.promptChars).toBeGreaterThan(started.briefingChars);
    expect((started.promptChars ?? 0) - started.briefingChars).toBe(
      roundPromptOverhead({
        goalId: "goal_prompt",
        budget: 4,
        // bit's own worker skills are always in the index (encv D6).
        workerSkills: BIT_WORKER_SKILLS,
      }),
    );

    // The budget the round was opened under is in the text, because it is the one fact
    // about *this* round a planner cannot read out of the graph.
    expect(prompt).toContain("at most 4 intent(s)");
    // And the disposition is demanded rather than suggested.
    expect(prompt).toContain("THIS IS NOT OPTIONAL");
  });

  test("carries the authorized scope, above the briefing and outside its ceiling", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 4,
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_scope");
        // Authored before the round is opened, which is the only order that matters: the
        // block is a point-in-time copy taken when the prompt is fixed.
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.gen(function* () {
              const caller = {
                callerScope: operatorScope(TARGET),
                targetId: TARGET,
              };
              yield* store.addScopeEntry(caller, {
                effect: "in",
                kind: "subtree",
                value: "acme.test",
                source: "operator",
              });
              yield* store.addScopeEntry(caller, {
                effect: "out",
                kind: "host",
                value: "blog.acme.test",
                source: "operator",
              });
            }),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );

    // The trigger is its first message; what it was given is its stage's message.
    expect(recorder.prompts[0]).toBe(taskReadyMessage("planner-round"));
    const prompt = await stagePromptOf(runtime, "goal_scope");

    // The round is told the scope, which it never was before this slice.
    expect(prompt).toContain("[Authorized testing scope — highest priority]");
    expect(prompt).toContain("acme.test and every subdomain");
    expect(prompt).toContain("blog.acme.test (that host only)");
    // The planner's variant: it cannot call `record_asset`, so it is not told to.
    expect(prompt).not.toContain("record_asset");
    expect(prompt).toContain("does not grant authorization");

    /*
     * **Above the briefing, and the briefing's bytes are unchanged.**
     *
     * The briefing is appended verbatim so the briefing panel can claim it shows the same
     * bytes the planner received. The block goes in the preamble for exactly that reason,
     * and these two assertions are what keep the claim true: the prompt still *ends* with
     * the briefing, and the block appears before it.
     */
    const briefing = await runtime.runPromise(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          // The round's opening is the briefing's first section (goal port G2).
          buildGoalBriefing("goal_scope", undefined, {
            opening: FIRST_ROUND_OPENING,
          }).pipe(Effect.provideService(ObservationStore, store)),
        ),
      ).pipe(Effect.orDie),
    );
    expect(untagged(prompt).endsWith(briefing.rendered)).toBe(true);
    expect(briefing.rendered).not.toContain("Authorized testing scope");
    expect(prompt.indexOf("[Authorized testing scope")).toBeLessThan(
      prompt.indexOf("THE RECORD FOLLOWS"),
    );

    /*
     * **The block is outside the briefing ceiling, and the overhead accounts for it.**
     *
     * `briefingChars` is unchanged by the block — it bounds the briefing and the block is
     * not part of it — while `promptChars` grew. `roundPromptOverhead` is what makes that
     * checkable rather than a sentence in a comment, and it now takes the block.
     */
    expect(started.briefingChars).toBe(briefing.rendered.length);
    expect(started.promptChars).toBe(prompt.length);
    const scopeBlock = renderScopeBlock({
      scope: {
        entries: [
          {
            entryId: "ignored",
            targetId: TARGET,
            effect: "in",
            kind: "subtree",
            value: "acme.test",
            source: "operator",
            note: null,
            createdAt: 0,
          },
          {
            entryId: "ignored-2",
            targetId: TARGET,
            effect: "out",
            kind: "host",
            value: "blog.acme.test",
            source: "operator",
            note: null,
            createdAt: 0,
          },
        ],
        hostLabels: [],
        assetLabels: [],
      },
      audience: "planner",
    });
    expect((started.promptChars ?? 0) - started.briefingChars).toBe(
      roundPromptOverhead({
        goalId: "goal_scope",
        budget: 4,
        scopeBlock,
        workerSkills: BIT_WORKER_SKILLS,
      }),
    );
    // And the figure genuinely moved: an overhead computed without the block would now be
    // wrong, which is the regression this guards.
    expect(
      roundPromptOverhead({ goalId: "goal_scope", budget: 4 }),
    ).toBeLessThan(
      roundPromptOverhead({ goalId: "goal_scope", budget: 4, scopeBlock }),
    );
  });

  test("tells the planner what to do if its tools have not reached it yet", async () => {
    // DECISIONS.md §24.2 caveat 1: an MCP registration can be connected and not yet
    // callable — in 3 of 8 first prompts after a registration the model reported the tool
    // was not exposed and the endpoint saw no call — and there is **no API to read that
    // registry**, so a round cannot confirm exposure before prompting. The prompt is never
    // resubmitted either. So the round tolerates a first-turn absence deliberately: the
    // planner is told to say so and stop rather than to improvise in prose, which leaves a
    // round an operator can simply run again.
    const assembled = assembleRoundPrompt({
      goalId: "goal_x",
      budget: 5,
      briefing: "",
    });
    expect(assembled.prompt).toContain("IF YOUR TOOLS ARE NOT THERE");
    expect(assembled.prompt).toContain("a known timing fault in the harness");
    expect(assembled.prompt).toContain(
      "Say plainly that the planner tools\nwere not available and stop",
    );
    expect(assembled.prompt).toContain("prose is not\na record");
    // Never told to retry: a resubmitted prompt would mint fresh operation ids and commit
    // a second set of intents that `create_exploration_intent`'s receipts could not recognise as a replay.
    expect(assembled.prompt).not.toContain("try again");
  });

  test("a briefing over the ceiling refuses the round and starts nothing", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      budget: 5,
    });
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_huge");
        const planner = yield* PlanSupervisor;
        // A ceiling of one character, so the shortest possible briefing is over it. The
        // alternative — writing 320 000 characters of observations — would test the same
        // branch and take a second to set up.
        return yield* Effect.result(
          planner.start({ ...input, briefingMaxChars: 1 }),
        );
      }),
    );

    expect(refused._tag).toBe("Failure");
    if (refused._tag !== "Failure") return;
    const failure = refused.failure;
    // **Not a `PlanRefused`**: it carries two numbers no reason on that error has a place
    // for, and it is the same error the goal-briefing route turns into the
    // `GoalBriefingRefused` the panel renders — so an operator meets one refusal for one
    // fact whichever surface they hit it on.
    expect(failure._tag).toBe("GoalBriefingTooLarge");
    if (failure._tag !== "GoalBriefingTooLarge") return;
    expect(failure.maxChars).toBe(1);
    expect(failure.sizeChars).toBeGreaterThan(1);
    expect(failure.goalId).toBe("goal_huge");

    // **Started nothing**, which is the requirement and the reason the briefing is built
    // before the goal is claimed: no row, no directory, no session, no registration, no
    // prompt. A row would have blocked every later round on this goal until a sweep.
    expect(recorder.order).toEqual([]);
    expect(recorder.registrations).toEqual([]);
    expect(recorder.prompts).toEqual([]);
    const rows = await runtime.runPromise(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          store.roundsForGoal("goal_huge"),
        ),
      ).pipe(Effect.orDie),
    );
    expect(rows).toEqual([]);

    // And the goal is free: a second start on it is not refused `goal_busy`, which it
    // would be if the claim had leaked.
    const after = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_huge");
        const planner = yield* PlanSupervisor;
        return yield* Effect.result(planner.start(input));
      }),
    );
    expect(after._tag).toBe("Success");
  });

  test("a goal this target does not hold is refused goal_not_found, from the briefing read", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { workspace, runtime, ready } = world(scriptFor, recorder, {});
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const planner = yield* PlanSupervisor;
        return yield* Effect.result(
          planner.start({
            targetId: TARGET,
            goalId: "goal_absent",
            workspace,
            title: "bit planner: absent",
          }),
        );
      }),
    );

    expect(refused._tag).toBe("Failure");
    if (refused._tag !== "Failure") return;
    // Reported from the briefing read rather than from `openRound`, because the briefing
    // is now built first — the same fact, the same reason, one step earlier.
    expect(planRefused(refused.failure).reason).toBe("goal_not_found");
    expect(recorder.order).toEqual([]);
  });
});

/* ── Starting a round ────────────────────────────────────────────────────────── */

describe("opening a planner round", () => {
  test("returns while the round is still going, with everything already in place", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: undefined,
    });
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      { budget: 7 },
    );
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );

    // The long poll has not returned, so the round is still going — and the start call has
    // already answered. That is the whole shape of this module.
    const running = await runtime.runPromise(
      Effect.flatMap(PlanSupervisor, (planner) => planner.running),
    );
    expect(running).toEqual([
      {
        roundId: started.roundId,
        targetId: TARGET,
        goalId: "goal_one",
        harnessSessionId: started.harnessSessionId,
        stage: 1,
        startedAt: started.startedAt,
      },
    ]);
    // The goal's "Intents per round" (5 by default), under the server's ceiling of 7.
    expect(started.budget).toBe(5);
    expect(started.stages).toBe(1);

    // Session, then registration, then prompt. The order is the claim: a prompt sent
    // before the registration is a planner with no endpoint to call.
    const planning = join(
      root,
      "targets",
      TARGET,
      "planning",
      `${started.roundId}-s1`,
    );
    expect(recorder.order).toEqual([
      `create:${planning}`,
      "register:bit-planner",
      // The real prompt now: the round's framing with the goal briefing pasted in. The
      // assertion rebuilds it from the same assembler rather than restating the text,
      // because what is being checked here is the *order* — session, registration,
      // then prompt — and a literal would make this test about the wording.
      "prompt",
    ]);
    // Never the workspace. On a harness that registers per directory (DECISIONS.md §24.2) a
    // planner session in the workers' folder would see every `bit-<attemptId>` registered
    // there.
    expect(recorder.order.some((entry) => entry.includes(workspace))).toBe(
      false,
    );

    // The credential the harness was handed resolves to a *round* grant for this round,
    // and the bearer is the registration's only carrier of it.
    const registration = recorder.registrations[0];
    // The same name in every round: Claude Code's prompt cache is found by it.
    expect(registration?.name).toBe("bit-planner");
    const bearer = (registration?.bearer ?? "").replace("Bearer ", "");
    const credentials = await registry;
    const grant = await runtime.runPromise(credentials.resolve(bearer));
    expect(grant?._tag).toBe("round");
    expect(grant).toMatchObject({
      targetId: TARGET,
      goalId: "goal_one",
      roundId: started.roundId,
      roundFence: 0,
      callerScope: `${TARGET}/round/${started.roundId}`,
    });
    // A round credential always carries a clock expiry; only a goal's may be without one.
    expect(typeof (grant?.expiresAt ?? null)).toBe("number");

    await runtime.runPromise(releaseAll());
    await runtime.dispose();

    const rows = readAfterShutdown(root);
    expect(rows.rounds).toHaveLength(1);
    expect(rows.rounds[0]).toMatchObject({
      id: started.roundId,
      goal_id: "goal_one",
      budget: 5,
      // Nothing recorded a disposition: there are no tools yet, and settlement never
      // invents the planner's answer.
      disposition: null,
      // Where the graph stood when its opening and briefing were read, before the row was
      // written (goal port G2 fix 2): the next round's "what changed" starts there.
      briefed_at_sequence: 0,
    });
    const round = rows.rounds[0];
    expect(round?.briefed_at).not.toBeNull();
    expect(round?.briefed_at ?? Infinity).toBeLessThanOrEqual(
      round?.started_at ?? 0,
    );
    expect(rows.events.map((event) => event.kind)).toEqual([
      "plan.round.started",
      "plan.round.settled",
    ]);
    expect(
      rows.events.every((event) => event.subject_id === started.roundId),
    ).toBe(true);
    // Every stage is a fresh session (goal-loop slice 4a): no planner lineage is kept.
    expect(rows.lineages).toEqual([]);
  });

  test("a round's narration reaches the bus under the round, with no attempt on it", async () => {
    /*
     * The widening slice 8 needed, and the one thing a planner chat cannot do without.
     *
     * Before this, a round's harness stream was drained only so a terminal
     * `session.execution.*` could be read off it, and the entries were thrown away: the bus
     * was keyed by attempt id and a round has no attempt. Now the subject is tagged, so an
     * entry published under a round is reachable by a subscriber filtering on it — which is
     * exactly what the live transcript does on its way to the browser.
     *
     * Publishing is still not persisting. An entry published with nobody listening is gone;
     * this test subscribes first, which is why the subscription is established before the
     * round is started and not after.
     */
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [
        {
          type: "session.text.ended",
          sequence: 1,
          at: 1_700_000_000_000,
          outcome: undefined,
          detail: { _tag: "reply", text: "two dimensions are untested" },
        },
      ],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const narrations = yield* RunNarrations;
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: TARGET }), 1),
          ),
        );
        // The bus replays nothing, so the subscription has to exist before the round is
        // prompted. `subscriberCount` moves after `PubSub.subscribe` returns, which is what
        // makes it usable as a readiness signal rather than a guess.
        yield* Effect.timeout(
          Effect.gen(function* () {
            while ((yield* narrations.subscriberCount) === 0) {
              yield* Effect.sleep("5 millis");
            }
          }),
          "10 seconds",
        );
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const received: readonly RunNarration[] = yield* Fiber.join(collected);
        return { started, received };
      }).pipe(Effect.orDie),
    );

    expect(observed.received).toHaveLength(1);
    const entry = observed.received[0];
    expect(entry?.targetId).toBe(TARGET);
    // Under the round, not under an attempt — and not under the goal: a goal's narration is
    // several rounds' worth, and the chat groups by the thing the records can corroborate.
    expect(entry?.subject).toEqual({
      _tag: "round",
      roundId: observed.started.roundId,
    });
    expect(entry?.harnessSessionId).toBe(
      observed.started.harnessSessionId ?? "",
    );
    expect(entry?.entry.detail).toEqual({
      _tag: "reply",
      text: "two dimensions are untested",
    });

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });

  test("two starts on one goal: one wins, the other is refused naming the holder", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        // Both in the same tick. This is the case `openRound`'s own check cannot refuse:
        // each fiber would be inside `startHalf` before the other had written a row, so
        // both would pass the store's "is a round already running on this goal" query.
        // What refuses one of them is the synchronous claim taken before either forks.
        return yield* Effect.all(
          [
            Effect.result(planner.start(input)),
            Effect.result(planner.start(input)),
          ],
          { concurrency: 2 },
        );
      }).pipe(Effect.orDie),
    );

    const wins = outcome.filter((result) => result._tag === "Success");
    const refusals = outcome.filter((result) => result._tag === "Failure");
    expect(wins).toHaveLength(1);
    expect(refusals).toHaveLength(1);
    const refused = refusals[0];
    if (refused?._tag !== "Failure") throw new Error("expected a refusal");
    expect(planRefused(refused.failure).reason).toBe("goal_busy");
    // Named, not merely refused: a second browser tab's operator has to be told which
    // round is holding the goal (the spec's §5, condition 3).
    const winner = wins[0];
    if (winner?._tag !== "Success") throw new Error("expected a start");
    expect(planRefused(refused.failure).detail).toContain(
      winner.success.roundId,
    );
    expect(planRefused(refused.failure).detail).toContain("goal_one");

    // And the refusal wrote nothing: one row, one session, one registration.
    expect(recorder.registrations).toHaveLength(1);

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
    expect(readAfterShutdown(root).rounds).toHaveLength(1);
  });

  test("a second round on the same goal is accepted once the first has settled", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const first = yield* planner.start(input);
        // Settles the first round by letting its long poll return, then waits for its row
        // to leave `running` — which is also the moment the goal claim is back.
        yield* release(first.harnessSessionId);
        yield* awaitSettled(first.roundId);
        const second = yield* planner.start(input);
        yield* release(second.harnessSessionId);
        yield* awaitSettled(second.roundId);
        return { first, second };
      }).pipe(Effect.orDie),
    );

    expect(outcome.second.roundId).not.toBe(outcome.first.roundId);
    // Every stage starts a fresh session (goal-loop slice 4a): no parent, no lineage.
    expect(recorder.parents).toEqual([undefined, undefined]);

    await runtime.dispose();
    const rows = readAfterShutdown(root);
    expect(rows.rounds.map((round) => round.id)).toEqual([
      outcome.first.roundId,
      outcome.second.roundId,
    ]);
    expect(rows.lineages).toEqual([]);
  });
});

/* ── The goal's main agent chooses the harness and model ─────────────────────── */

describe("the goal's settings", () => {
  /** Sets `goalId`'s main agent to `harness`/`model`, through the store's own save. */
  const mainAgent = (
    goalId: string,
    harness: string | null,
    model: string | null,
  ) =>
    Effect.gen(function* () {
      const stores = yield* TargetStores;
      yield* withTargetStore(stores, TARGET, (store) =>
        Effect.gen(function* () {
          const current = yield* store.goalSettings(goalId);
          yield* store.saveGoalSettings(
            goalId,
            {
              ...current.settings,
              plannerChain: [
                {
                  definitionId: MAIN_AGENT_DEFINITION_ID,
                  brief: "",
                  pill: { harness, model, thinking: null },
                },
              ],
            },
            current.version,
          );
        }),
      ).pipe(Effect.orDie);
    });

  test("a round runs on the main agent's model when the request names none", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        yield* mainAgent("goal_one", null, "openai/gpt-5.6-sol");
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );
    expect(started.modelId).toContain("gpt-5.6-sol");

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });

  test("a main agent on an instance this server cannot give is refused, never swapped for the default", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        yield* mainAgent("goal_one", "nowhere:default", null);
        const planner = yield* PlanSupervisor;
        return yield* Effect.result(planner.start(input));
      }).pipe(Effect.orDie),
    );
    if (refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(refused.failure).reason).toBe("harness_not_ready");
    expect(planRefused(refused.failure).detail).toContain("nowhere:default");
    // A planner round has no attempt to be pinned, so nothing about attempts is said.
    expect(planRefused(refused.failure).detail).not.toContain("attempt");
    // Nothing was asked of a harness.
    expect(recorder.order).toEqual([]);
    await runtime.dispose();
  });
});

describe("a main agent on the server's default (goal port, D4)", () => {
  /**
   * Two instances: the first configured is down, the second is the scripted harness and
   * ready. The resolver's own default is the second (first *ready*); a pill's `null` is the
   * first (first *configured*).
   */
  const firstDown: Layer.Layer<HarnessResolver, never, AgentHarness> =
    Layer.effect(
      HarnessResolver,
      Effect.map(AgentHarness, (harness) =>
        HarnessResolver.fromEntries([
          {
            instance: {
              ...harness.instance,
              instanceId: InstanceId.make("cc-first"),
              displayName: "Claude Code (first)",
            },
            harness: undefined,
            reason:
              "Claude Code (first) did not start: its config folder is missing",
          },
          { instance: harness.instance, harness },
        ]),
      ),
    );

  test("is the first configured instance, refused by name while it is down, never moved to the ready one", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      resolver: firstDown.pipe(
        Layer.provide(fakeClient(scriptFor, recorder, {})),
      ),
    });
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        // The built-in settings: every pill on the server's default.
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        return yield* Effect.result(planner.start(input));
      }).pipe(Effect.orDie),
    );
    if (refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(refused.failure).reason).toBe("harness_not_ready");
    expect(planRefused(refused.failure).detail).toContain("cc-first");
    expect(planRefused(refused.failure).detail).toContain(
      "its config folder is missing",
    );
    // Nothing was asked of the ready instance either.
    expect(recorder.order).toEqual([]);
    await runtime.dispose();
  });
});

/* ── Refusals leave nothing behind ───────────────────────────────────────────── */

describe("a refused round", () => {
  test("an instance this server cannot give it is refused before anything is claimed", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      // Nothing configured, so every resolution is refused by name.
      resolver: HarnessResolver.empty,
    });
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const refused = yield* Effect.result(
          planner.start({ ...input, instanceId: "removed:default" }),
        );
        // The goal is not held: a second start gets the same refusal rather than
        // `goal_busy`, which is the only way to observe a claim that was never taken.
        const again = yield* Effect.result(planner.start(input));
        return { refused, again };
      }).pipe(Effect.orDie),
    );

    if (outcome.refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(outcome.refused.failure).reason).toBe(
      "harness_not_ready",
    );
    if (outcome.again._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(outcome.again.failure).reason).toBe("harness_not_ready");
    // Nothing was asked of a harness and nothing was written.
    expect(recorder.order).toEqual([]);

    await runtime.dispose();
    expect(readAfterShutdown(root).rounds).toEqual([]);
  });

  test("an ended goal is refused, and the claim taken for it is given back", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const stores = yield* TargetStores;
        yield* withTargetStore(stores, TARGET, (store) =>
          store.endGoal(
            { callerScope: operatorScope(TARGET), targetId: TARGET },
            {
              operationId: "op_end",
              goalId: "goal_one",
              status: "ended",
              endedBy: "operator",
              reason: "not worth pursuing",
            },
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const refused = yield* Effect.result(planner.start(input));
        // `goal_not_active` again rather than `goal_busy`: the claim the first start took
        // before `openRound` refused it was released on the way out.
        const again = yield* Effect.result(planner.start(input));
        return { refused, again };
      }).pipe(Effect.orDie),
    );

    if (outcome.refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(outcome.refused.failure).reason).toBe("goal_not_active");
    expect(planRefused(outcome.refused.failure).detail).toContain("is ended");
    if (outcome.again._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(outcome.again.failure).reason).toBe("goal_not_active");

    await runtime.dispose();
    // No row at all, and in particular none that says `running` for a sweep to find.
    expect(readAfterShutdown(root).rounds).toEqual([]);
  });

  test("a goal of another target is refused as not found", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        return yield* Effect.result(
          planner.start({ ...input, goalId: "goal_nobody_has" }),
        );
      }).pipe(Effect.orDie),
    );

    if (refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(refused.failure).reason).toBe("goal_not_found");

    await runtime.dispose();
    expect(readAfterShutdown(root).rounds).toEqual([]);
  });

  /**
   * A stage that fails is skipped, and the round still settles (goal-loop slice 4a).
   *
   * The finding an earlier slice was sent back for still holds, now per stage: the stage's
   * row is written before anything that can fail, so a failure after it must leave the row
   * **ended** — `skipped`, with why — the round **settled** with the pair of events, every
   * grant and registration gone, and the goal free to take another round in this process.
   * A main agent that was skipped concluded nothing, so the round is `uncertain`, never
   * `interrupted`: nobody stopped anything.
   */
  for (const fault of [
    {
      what: "the harness will not create the session",
      faults: { createSession: 1 } as Faults,
      promptFails: false,
      skipped: /its session on '[^']+' on model '[^']+' would not open/,
      sessions: 1,
      // The harness's refusal, reported with its cause (er fix 1, M3).
      reported: true,
    },
    {
      what: "the harness has a bug while creating the session",
      faults: { createDefect: 1 } as Faults,
      promptFails: false,
      skipped: /it failed/,
      sessions: 1,
      reported: false,
    },
    {
      what: "the harness refuses the prompt",
      faults: {} as Faults,
      promptFails: true,
      skipped: /would not take its message/,
      sessions: 2,
      reported: true,
    },
  ]) {
    test(`a stage that fails (${fault.what}) is skipped, and the round settles and frees the goal`, async () => {
      const recorder = emptyRecorder();
      const { scriptFor, release } = scripts({
        narration: [],
        status: "succeeded",
      });
      let prompts = 0;
      const scripted = (sessionId: string): Script => {
        const script = scriptFor(sessionId);
        return fault.promptFails && prompts === 0
          ? { ...script, promptFails: true }
          : script;
      };
      const probe = await reportingProbe();
      const { root, workspace, runtime, ready, registry } = world(
        (sessionId) => {
          const script = scripted(sessionId);
          return script;
        },
        recorder,
        { askTimeout: "10 millis", faults: fault.faults, logger: probe.logger },
      );
      await ready;

      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* goal(root, workspace, "goal_one");
          const planner = yield* PlanSupervisor;
          const first = yield* Effect.result(planner.start(input));
          yield* awaitNoRunningRound();
          prompts = 1;
          const second = yield* Effect.result(planner.start(input));
          if (second._tag === "Success") {
            yield* release(second.success.harnessSessionId);
            yield* awaitSettled(second.success.roundId);
          }
          const stages =
            first._tag === "Success"
              ? yield* Effect.flatMap(TargetStores, (stores) =>
                  withTargetStore(stores, TARGET, (store) =>
                    chainStagesOf(store, first.success.roundId),
                  ),
                ).pipe(Effect.orDie)
              : [];
          return { first, second, stages };
        }).pipe(Effect.orDie),
      );

      // The round began — the chain carries on past a failing stage — and answered.
      if (outcome.first._tag !== "Success")
        throw new Error("expected the round to begin");
      expect(outcome.first.success.stages).toBe(1);
      expect(outcome.stages.map((stage) => stage.status)).toEqual(["skipped"]);
      expect(outcome.stages[0]?.failure ?? "").toMatch(fault.skipped);
      expect(outcome.second._tag).toBe("Success");

      await runtime.dispose();
      const rows = readAfterShutdown(root);
      expect(rows.rounds).toHaveLength(2);
      const skipped = rows.rounds[0];
      expect(skipped?.status).toBe("uncertain");
      expect(skipped?.ended_at).not.toBeNull();
      expect(skipped?.write_fence).toBe(1);
      expect(
        rows.events
          .filter((event) => event.subject_id === skipped?.id)
          .map((event) => event.kind),
      ).toEqual(["plan.round.started", "plan.round.settled"]);
      expect(rows.rounds[1]?.status).toBe("settled");
      // No dangling grant: whatever the skipped stage acquired went with its scope.
      const credentials = await registry;
      expect(await Effect.runPromise(credentials.size)).toBe(0);
      // Every registration made was taken back.
      expect(recorder.unregistrations).toHaveLength(
        recorder.registrations.length,
      );
      expect(
        recorder.order.filter((entry) => entry.startsWith("create:")),
      ).toHaveLength(fault.sessions);
      // Nobody stopped anything.
      expect(recorder.interrupts).toEqual([]);
      // A harness's refusal reached the error reporter, with its cause and tagged as the
      // harness's (er fix 1, M3).
      const skips = (await probe.events()).filter((event) =>
        JSON.stringify(event).includes("a planner stage was skipped"),
      );
      await probe.close();
      if (fault.reported) {
        expect(skips).toHaveLength(1);
        expect(skips[0]?.["level"]).toBe("warning");
        expect(skips[0]?.["tags"]).toMatchObject({
          source: "harness",
          instance: STUB_INSTANCE.instanceId,
        });
      } else expect(skips).toHaveLength(0);
    });
  }
});

/* ── Stopping, and shutting down ─────────────────────────────────────────────── */

describe("whether a round ever reached its tool surface", () => {
  /**
   * The condition this exists for has no other symptom.
   *
   * DECISIONS.md §24.2 caveat 1 measured that an MCP registration can be
   * connected and **not yet callable**, and that there is no API to read the tool registry
   * — so the round cannot confirm exposure before prompting, and the prompt is never
   * resubmitted. A round that never had its tools settles exactly like a round that had
   * them and chose to say nothing: `settled`, `disposition: null`. The only thing that
   * tells them apart is whether the MCP endpoint ever saw a request under the round's own
   * caller scope.
   *
   * These two tests exist because the figure previously had **no reader at all** — the
   * module documented the diagnostic and nothing consulted the counter, so the distinction
   * the comment promised was one nobody could make. A review found that. What is asserted
   * here is that `settle` really reads it, on the one settlement path whose answer a caller
   * can see; the log line it also writes comes from the same call.
   */
  const scopeOf = (roundId: string) => `${TARGET}/round/${roundId}`;

  test("a round whose session called the endpoint reports the calls it made", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // Driven the way the MCP auth middleware drives it: `increment` for the round's own
        // caller scope, after the bearer has resolved. Three calls, so the assertion is
        // about the number rather than about zero-versus-not.
        const calls = yield* McpCallCounter;
        yield* calls.increment(scopeOf(started.roundId));
        yield* calls.increment(scopeOf(started.roundId));
        yield* calls.increment(scopeOf(started.roundId));
        // Somebody else's scope, so the count is provably this round's and not the total.
        yield* calls.increment(`${TARGET}/attempt-elsewhere`);
        return yield* planner.stop(started.roundId);
      }).pipe(Effect.orDie),
    );

    expect(outcome.toolCallsSeen).toBe(3);
  });

  test("a round that never called reports zero, which is the Spike B condition", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const stopped = yield* planner.stop(started.roundId);
        const stores = yield* TargetStores;
        const round = yield* withTargetStore(stores, TARGET, (store) =>
          store.loadRound(started.roundId),
        );
        return { stopped, round };
      }).pipe(Effect.orDie),
    );

    // Zero, and it is a **measured** zero: this process settled the round and read the
    // counter. The case that must not read the same is below.
    expect(outcome.stopped.toolCallsSeen).toBe(0);
    // Zero **and** no disposition is the conjunction the settlement warns about. The row
    // half of it is asserted here; the warning itself is a log line, which is the honest
    // extent of where this figure goes — it is not on the round row and not on
    // `plan.round.settled`, and `settle`'s own comment says so.
    expect(outcome.round?.disposition).toBeNull();
  });

  test("the zero-call warning blames the tool-exposure lag only when it fits", async () => {
    /*
     * The warning's **wording**, which used to be one sentence for four endings.
     *
     * Zero calls plus no disposition is worth saying, but why depends on how the round
     * ended. A round that ran to its own finish and never reached its tools is
     * DECISIONS.md §24.2 caveat 1 — the measured case where a registration is
     * connected and not yet callable — and that is a harness fault an operator should act
     * on by opening another round. A round an operator **stopped** ten seconds in has made
     * no call because nobody gave it time, and a start that failed never had a session at
     * all. Naming the exposure lag for those is a line that blames the wrong thing, which
     * is worse than no line: this figure is the whole mitigation for that condition and a
     * diagnostic that cries wolf is one nobody reads.
     */
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready, logged } = world(
      scriptFor,
      recorder,
      { askTimeout: "10 millis" },
    );
    await ready;

    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        return yield* planner.stop(started.roundId);
      }).pipe(Effect.orDie),
    );

    const warned = logged.filter(
      (line) =>
        line.level === "Warn" &&
        line.message.includes("made no authenticated tool call"),
    );
    // It still fires: zero and null is still the conjunction worth reporting.
    expect(warned).toHaveLength(1);
    // And it says what is true of a stop rather than reaching for the spike's finding.
    expect(warned[0]?.message).toContain("expected for how it ended");
    expect(warned[0]?.message).not.toContain("tool surface was never reached");

    await runtime.dispose();
  });

  test("a settlement that cannot read its own round says so", async () => {
    /*
     * The swallowed read, which is what this asserts the absence of.
     *
     * `settle` reads the round back for its disposition, so that "zero calls" can be
     * reported as the thing it actually is. That read was wrapped in `Effect.result` and the
     * failure case discarded with no log line at all — a settlement that could not read its
     * own round said **nothing** about it, on the one path every recovery story depends on.
     *
     * The fault is injected the only way it is reachable: the round's own table is taken out
     * from under the connection after the row exists. Both reads in the settlement path go
     * through it, so this also exercises the settlement-failure line beside it, and the two
     * together are the honest picture — the row is left for the startup sweep, and this
     * process says which parts of its own accounting it could not do.
     */
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready, logged } = world(
      scriptFor,
      recorder,
      { askTimeout: "10 millis" },
    );
    await ready;

    const stopped = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // The row is written and the round is running; now the table goes.
        yield* Effect.sync(() => {
          const database = new Database(
            join(root, "targets", TARGET, "hunt.sqlite"),
          );
          try {
            database.run(
              "ALTER TABLE planner_rounds RENAME TO planner_rounds_gone",
            );
          } finally {
            database.close();
          }
        });
        return yield* planner.stop(started.roundId);
      }).pipe(Effect.orDie),
    );

    // The read failed, and the settlement says which part of its own accounting it lost.
    const unread = logged.filter((line) =>
      line.message.includes("could not be read back at settlement"),
    );
    expect(unread).toHaveLength(1);
    expect(unread[0]?.level).toBe("Warn");
    // Beside it, the write that failed first — so the pair reads as one known handover to
    // the sweep rather than as a silent gap.
    expect(
      logged.some((line) => line.message.includes("could not be settled")),
    ).toBe(true);
    /*
     * The stop still answers, and what it answers is worth being precise about: `status` is
     * the status this settlement **decided**, which is `interrupted` because the operator
     * stopped the round — first-hand knowledge, unaffected by the row read failing. What
     * could not be written is the row, and that is the line beside it rather than a
     * different status here.
     */
    expect(stopped.status).toBe("interrupted");
    // A settlement *was* recorded, so the count is a measured `0` rather than a `null`.
    expect(stopped.toolCallsSeen).toBe(0);

    await runtime.dispose();
  });

  test("a stop with no settlement to report says it does not know, not zero", () => {
    /*
     * The other half of the figure, and the reason it is nullable.
     *
     * `toolCallsSeen` exists for one purpose: to separate "this round never reached its
     * tools" (DECISIONS.md §24.2 caveat 1, measured in 3 of 8 first prompts) from "it had
     * its tools and chose to say nothing". A stop that has no settlement recorded knows
     * neither — and answering `0` made it indistinguishable from the first, which is a
     * false negative on the only diagnostic that condition has.
     *
     * Asserted over the rule rather than over a run, because the window it covers is one
     * this process cannot be driven into from outside: the stretch between a round's row
     * committing and its first finalizer being registered, where a `stop` finds a fiber and
     * no settlement. The rule is what `stop` returns, so this is the same answer either
     * way, and the window is documented on `supervise` rather than asserted through it.
     */
    const unknown = roundStopReport({
      roundId: "rnd_unsettled",
      held: undefined,
      settled: undefined,
      stoppedAt: 1_700_000_000_000,
    });

    // `null`, not `0`: nothing was measured.
    expect(unknown.toolCallsSeen).toBeNull();
    // And the companions take the same care: a status this process did not observe is
    // `uncertain` rather than a claim.
    expect(unknown.status).toBe("uncertain");
    expect(unknown.credentialsRevoked).toBe(0);

    const known = roundStopReport({
      roundId: "rnd_settled",
      held: { targetId: TARGET, harnessSessionId: "ses_1" },
      settled: { status: "interrupted", grants: 1, toolCallsSeen: 0 },
      stoppedAt: 1_700_000_000_000,
    });

    // The contrast that makes the `null` mean something: a measured zero is still zero.
    expect(known.toolCallsSeen).toBe(0);
    expect(known.status).toBe("interrupted");
    expect(known.harnessSessionId).toBe("ses_1");
  });
});

describe("stopping a round", () => {
  test("settles `interrupted`, revokes the grant, unregisters and frees the goal", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      { askTimeout: "10 millis" },
    );
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const stopped = yield* planner.stop(started.roundId);
        return {
          started,
          stopped,
          // By the time `stop` returns the finalizer has run, so the goal is already free.
          // Asserted by starting another round rather than by reading a private map.
          next: yield* Effect.result(planner.start(input)),
          running: yield* planner.running,
        };
      }).pipe(Effect.orDie),
    );

    expect(outcome.stopped.status).toBe("interrupted");
    /**
     * One, and this number is the ordering guard.
     *
     * `credentials.issue` is an `acquireRelease` in the round's scope, so if the settling
     * finalizer were registered *before* it, scope finalizers running in reverse
     * acquisition order would revoke the grant first and `settle` would find none — which
     * is both a `stop` response that under-reports what it did and the window `settle`
     * argues against, a dead credential while the row still says `running`. A regression
     * that did exactly that was caught by this assertion.
     */
    expect(outcome.stopped.credentialsRevoked).toBe(1);
    expect(outcome.stopped.roundId).toBe(outcome.started.roundId);
    // We asked the harness to stop, which is what makes `interrupted` first-hand rather
    // than an inference from silence.
    expect(recorder.interrupts).toContain(
      outcome.started.harnessSessionId ?? "",
    );
    expect(recorder.unregistrations.map((entry) => entry.name)).toContain(
      "bit-planner",
    );
    expect(outcome.next._tag).toBe("Success");
    // The stopped round is gone from `running` and the new one is there.
    expect(outcome.running).toHaveLength(1);

    const credentials = await registry;
    const stoppedBearer = (recorder.registrations[0]?.bearer ?? "").replace(
      "Bearer ",
      "",
    );
    expect(
      await Effect.runPromise(credentials.resolve(stoppedBearer)),
    ).toBeUndefined();

    await runtime.dispose();
    const rows = readAfterShutdown(root);
    expect(rows.rounds[0]).toMatchObject({
      id: outcome.started.roundId,
      status: "interrupted",
      // Authority revoked durably as well as in memory, so a credential minted against
      // fence 0 is refused even after a restart.
      write_fence: 1,
    });
    expect(rows.rounds[0]?.ended_at).not.toBeNull();
    // The settled record is the supervisor's, with no harness answer on it. `observed` is
    // the sweep's field and null here is an honest absence rather than a missing one: this
    // path's sources are a `TerminalOutcome` and an interruption we caused, neither of
    // which is a harness observation. `RoundSettler` is tagged so the two cannot be mixed.
    const settled = rows.events.find(
      (event) => event.kind === "plan.round.settled",
    );
    expect(JSON.parse(settled?.payload ?? "{}")).toMatchObject({
      roundId: outcome.started.roundId,
      goalId: "goal_one",
      status: "interrupted",
      priorStatus: "running",
      settledBy: "supervisor",
      observed: null,
      disposition: null,
    });
  });

  test("a round nothing is driving is refused by name rather than guessed at", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { runtime, ready } = world(scriptFor, recorder);
    await ready;

    const refused = await runtime.runPromise(
      Effect.flatMap(PlanSupervisor, (planner) =>
        Effect.result(planner.stop("rnd_nobody_has")),
      ),
    );
    if (refused._tag !== "Failure") throw new Error("expected refusal");
    expect(planRefused(refused.failure).reason).toBe("unknown_round");
    // The sentence has to point an operator at the sweep, because a row that still says
    // `running` after a crash has no fiber here to interrupt.
    expect(planRefused(refused.failure).detail).toContain("startup sweep");
    await runtime.dispose();
  });

  test("a shutdown settles a round in flight", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      // Bounded short, because this is the path where the ask happens while the harness
      // child would also be being torn down. Ten seconds is right for an operator and
      // unusable for a suite.
      { askTimeout: "10 millis" },
    );
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        return yield* planner.start(input);
      }).pipe(Effect.orDie),
    );

    // Nothing released the long poll, so the round is live when the layer's scope closes.
    // Closing it interrupts the fiber map, which runs each round's finalizer.
    await runtime.dispose();

    const rows = readAfterShutdown(root);
    expect(rows.rounds[0]).toMatchObject({
      id: started.roundId,
      // `interrupted` rather than `uncertain`: a shutdown is us stopping the round, which
      // is the one status we have first-hand. A row left `running` here is the thing this
      // test exists to prevent — it would be a goal blocked until the next sweep.
      status: "interrupted",
      write_fence: 1,
    });
    expect(rows.events.map((event) => event.kind)).toEqual([
      "plan.round.started",
      "plan.round.settled",
    ]);
    // Said as what it was: the server stopping, not an operator's Stop round.
    expect(rows.stages.map((stage) => [stage.status, stage.failure])).toEqual([
      ["interrupted", "the server stopped while this stage ran"],
    ]);
    const credentials = await registry;
    expect(
      await Effect.runPromise(
        credentials.resolve(
          (recorder.registrations[0]?.bearer ?? "").replace("Bearer ", ""),
        ),
      ),
    ).toBeUndefined();
  });

  test("a harness that stated its own outcome settles to it, and is not interrupted again", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        yield* release(round.harnessSessionId);
        // The round ends by itself, so there is no `stop` to await: by the time it has
        // settled its fiber is gone from the map and a stop would be `unknown_round`.
        yield* awaitSettled(round.roundId);
        return round;
      }).pipe(Effect.orDie),
    );

    // A session that reported its own outcome has already stopped, so nothing asked it to
    // stop again: that would be a pointless round trip on every clean round.
    expect(recorder.interrupts).toEqual([]);

    await runtime.dispose();
    const rows = readAfterShutdown(root);
    // `settled`, not `succeeded`: a round does not pass or fail, and what it concluded is
    // its disposition, which is null because nothing recorded one.
    expect(rows.rounds[0]).toMatchObject({
      id: started.roundId,
      status: "settled",
      disposition: null,
    });
  });

  test("a harness that cannot be asked settles `uncertain`, never `failed`", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: undefined,
      statusUnreachable: true,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;

    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_one");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        // The wait returns, saying the session is no longer running and nothing about how
        // it went; `session.get` then fails. Two absences, and the only honest answer.
        yield* release(round.harnessSessionId);
        yield* awaitSettled(round.roundId);
        return round;
      }).pipe(Effect.orDie),
    );

    await runtime.dispose();
    expect(readAfterShutdown(root).rounds[0]?.status).toBe("uncertain");
  });
});

/* ── Steering a live round ───────────────────────────────────────────────────── */

describe("steering the round that is live on a goal", () => {
  test("a steer reaches it, wrapped so the planner knows who is speaking", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_steer");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        const steered = yield* planner.steer({
          goalId: "goal_steer",
          directive: "The operator says the admin console is out of scope.",
          urgency: "queued",
          messageId: "aaaa0000bbbb1111cccc2222dddd3333",
        });
        return { round, steered };
      }).pipe(Effect.orDie),
    );

    expect(outcome.steered._tag).toBe("steered");
    if (outcome.steered._tag === "steered") {
      expect(outcome.steered.roundId).toBe(outcome.round.roundId);
      expect(outcome.steered.harnessSessionId).toBe(
        outcome.round.harnessSessionId ?? "",
      );
      expect(outcome.steered.delivered).toBe(true);
    }
    expect(recorder.steers).toHaveLength(1);
    // Queued by default and the urgency is carried through, not re-decided here.
    expect(recorder.steers[0]?.urgency).toBe("queued");
    // Wrapped, not bare: the planner has to be able to tell "the operator's agent is
    // redirecting me" from "the operator is talking to me" — it is talking to neither.
    expect(recorder.steers[0]?.text).toContain(
      "A DIRECTIVE FROM THE GOAL AGENT",
    );
    expect(recorder.steers[0]?.text).toContain("admin console");
    // And the session's rules are not restated: this is the same session, which is the
    // whole reason steering beats opening a round.
    expect(recorder.steers[0]?.text).not.toContain("THE RECORD FOLLOWS");

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });

  /**
   * The settlement defect S7a recorded one rank down from the harness's answer, and did
   * not fix.
   *
   * `report.narrated` is per-*stream*, not per-turn: the narration fiber records the last
   * terminal `session.execution.*` the subscription has seen, and the subscription spans
   * the whole round. So a round whose first turn terminalised and was then steered held
   * turn one's event while turn two ran, and `roundSettlementFor` ranks it **second** — so
   * a settlement that got nothing out of `sessionStatus` asserted turn one's outcome about
   * turn two. Here that is a `settled` round for a turn nothing ever said anything about.
   *
   * `status: undefined` is what makes the rank visible rather than hidden behind rank 1:
   * the harness has no outcome to give, which is the common case on a session whose turn
   * was interrupted. `uncertain` is the right answer — "we could not find out" — and it is
   * never `failed`.
   *
   * **Two narration entries, and the second one is the synchronisation.** `narrateRound`
   * publishes an entry and *then* records its outcome, in that order, and
   * `Stream.runForEach` processes entries one at a time — so receiving the second entry
   * over the bus proves the first one's outcome has already landed in `report.narrated`.
   * Waiting for the terminal entry alone would leave a window in which the steer cleared a
   * field nothing had written yet, and the test would pass for the wrong reason.
   */
  test("a steered round does not settle from the previous turn's terminal event", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [
        {
          type: "session.execution.succeeded",
          sequence: 1,
          at: 1_700_000_000_000,
          // Turn one's, and the only outcome anything in this test states.
          outcome: "succeeded",
          detail: { _tag: "opaque" },
        },
        {
          type: "session.text.ended",
          sequence: 2,
          at: 1_700_000_000_001,
          outcome: undefined,
          detail: { _tag: "reply", text: "turn one is done" },
        },
      ],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const narrations = yield* RunNarrations;
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: TARGET }), 2),
          ),
        );
        yield* Effect.timeout(
          Effect.gen(function* () {
            while ((yield* narrations.subscriberCount) === 0) {
              yield* Effect.sleep("5 millis");
            }
          }),
          "10 seconds",
        );
        const input = yield* goal(root, workspace, "goal_steered");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        // Both entries seen, so turn one's outcome is in the report before the steer.
        yield* Fiber.join(collected);
        const steered = yield* planner.steer({
          goalId: "goal_steered",
          directive: "Carry on with the second dimension.",
          urgency: "queued",
          messageId: "cccc0000dddd1111eeee2222ffff3333",
        });
        // Turn two's long poll returns having said nothing about how it went, which is
        // what an interrupted or a dropped turn leaves behind.
        yield* release(round.harnessSessionId);
        yield* awaitSettled(round.roundId);
        const stores = yield* TargetStores;
        const row = yield* withTargetStore(stores, TARGET, (store) =>
          store.loadRound(round.roundId),
        );
        return { steered, row };
      }).pipe(Effect.orDie),
    );

    expect(observed.steered._tag).toBe("steered");
    expect(recorder.steers).toHaveLength(1);
    // Not `settled`: that would be turn one's `succeeded` read as the round's answer.
    expect(observed.row?.status).toBe("uncertain");
    // And the round concluded nothing, which the honest record says alongside it.
    expect(observed.row?.disposition).toBeNull();

    await runtime.dispose();
  });

  /**
   * The other order, which must not change: a steer the harness **refused** started no new
   * turn, so the terminal event the stream carried is still the last turn's and still the
   * right thing to settle from. Clearing before the prompt rather than after acceptance
   * would have lost it.
   */
  test("a refused steer leaves the terminal event it has not superseded", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [
        {
          type: "session.execution.succeeded",
          sequence: 1,
          at: 1_700_000_000_000,
          outcome: "succeeded",
          detail: { _tag: "opaque" },
        },
        {
          type: "session.text.ended",
          sequence: 2,
          at: 1_700_000_000_001,
          outcome: undefined,
          detail: { _tag: "reply", text: "turn one is done" },
        },
      ],
      status: undefined,
      steerFails: true,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const narrations = yield* RunNarrations;
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: TARGET }), 2),
          ),
        );
        yield* Effect.timeout(
          Effect.gen(function* () {
            while ((yield* narrations.subscriberCount) === 0) {
              yield* Effect.sleep("5 millis");
            }
          }),
          "10 seconds",
        );
        const input = yield* goal(root, workspace, "goal_refused");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        yield* Fiber.join(collected);
        const refused = yield* Effect.result(
          planner.steer({
            goalId: "goal_refused",
            directive: "A directive the harness will not take.",
            urgency: "queued",
            messageId: "eeee0000ffff11112222333344445555",
          }),
        );
        yield* release(round.harnessSessionId);
        yield* awaitSettled(round.roundId);
        const stores = yield* TargetStores;
        const row = yield* withTargetStore(stores, TARGET, (store) =>
          store.loadRound(round.roundId),
        );
        return { refused, row };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    // Turn one's event, still the only turn there was, still the round's answer.
    expect(observed.row?.status).toBe("settled");

    await runtime.dispose();
  });

  test("a round's block deltas stay off the bus; its finished block and outcome do not", async () => {
    // A round has no live partial view, so a streaming driver's deltas would only crowd a
    // slow subscriber's sliding buffer. The first two entries on the bus are the terminal
    // event and the finished block; the round still settles from that event.
    const recorder = emptyRecorder();
    const delta = (sequence: number, text: string): HarnessNarration => ({
      type: "session.text.delta",
      sequence,
      at: 1_700_000_000_000 + sequence,
      outcome: undefined,
      detail: { _tag: "delta", blockId: "prt_1", channel: "reply", text },
    });
    const { scriptFor, release } = scripts({
      narration: [
        delta(1, "round "),
        delta(2, "done"),
        {
          type: "session.execution.succeeded",
          sequence: 3,
          at: 1_700_000_000_003,
          outcome: "succeeded",
          detail: { _tag: "opaque" },
        },
        // After the outcome, so receiving it proves the outcome was recorded (the steered
        // test above says why).
        {
          type: "session.text.ended",
          sequence: 4,
          at: 1_700_000_000_004,
          outcome: undefined,
          detail: { _tag: "reply", text: "round done", blockId: "prt_1" },
        },
      ],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const narrations = yield* RunNarrations;
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: TARGET }), 2),
          ),
        );
        yield* Effect.timeout(
          Effect.gen(function* () {
            while ((yield* narrations.subscriberCount) === 0) {
              yield* Effect.sleep("5 millis");
            }
          }),
          "10 seconds",
        );
        const input = yield* goal(root, workspace, "goal_deltas");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        const received = yield* Fiber.join(collected);
        yield* release(round.harnessSessionId);
        yield* awaitSettled(round.roundId);
        const stores = yield* TargetStores;
        const row = yield* withTargetStore(stores, TARGET, (store) =>
          store.loadRound(round.roundId),
        );
        return { received, row };
      }).pipe(Effect.orDie),
    );

    expect(observed.received.map((item) => item.entry.type)).toEqual([
      "session.execution.succeeded",
      "session.text.ended",
    ]);
    // The narrated outcome still reached the settlement.
    expect(observed.row?.status).toBe("settled");

    await runtime.dispose();
  });

  test("a goal with nothing live answers noLiveRound and delivers nothing", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const answer = await runtime.runPromise(
      Effect.gen(function* () {
        // A goal that exists and has never had a round: there is nothing to steer, and the
        // caller takes decision 12's other branch.
        yield* goal(root, workspace, "goal_quiet");
        const planner = yield* PlanSupervisor;
        return yield* planner.steer({
          goalId: "goal_quiet",
          directive: "Anything at all.",
          urgency: "queued",
          messageId: "11112222333344445555666677778888",
        });
      }).pipe(Effect.orDie),
    );

    expect(answer._tag).toBe("noLiveRound");
    expect(recorder.steers).toEqual([]);
    await runtime.dispose();
  });

  test("a steer that lost the race against settlement starts no unsupervised work", async () => {
    /*
     * DECISIONS.md §24.1, consequence 5, and the reason this method exists at all.
     *
     * A harness may never refuse a prompt — not for being busy and not for being finished — so
     * prompting the session of a round that has just settled starts a **new execution**,
     * with no supervisor watching it, no round record and no disposition. The supervisor
     * therefore has to refuse to deliver rather than let the harness decide, and the
     * assertion that matters is not the answer: it is that `prompt` was never called.
     */
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    const answer = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_late");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);
        yield* release(round.harnessSessionId);
        yield* awaitSettled(round.roundId);
        return yield* planner.steer({
          goalId: "goal_late",
          directive: "Too late to matter.",
          urgency: "queued",
          messageId: "99998888777766665555444433332222",
        });
      }).pipe(Effect.orDie),
    );

    expect(answer._tag).toBe("noLiveRound");
    expect(recorder.steers).toEqual([]);
    await runtime.dispose();
  });

  test("a settlement waits behind a steer that is already in flight", async () => {
    /*
     * The other half of the same race, and the half a sequence of calls cannot show.
     *
     * The window the claim is about is between the supervisor deciding the round is live
     * and the prompt landing: if a settlement could run inside it, the directive would
     * arrive at a session whose credential had just been revoked and whose round row had
     * left `running` — which on such a harness is new, unsupervised work. The one permit is what
     * closes it, so a steer that is parked inside the harness holds the settlement off
     * until it has been delivered.
     *
     * Read off `recorder.order`: `steer` before `interrupt` is the ordering, and the
     * settlement's interrupt is the first thing `conclude` does after taking the permit.
     */
    const steerGate = Deferred.makeUnsafe<void>();
    const steerEntered = Deferred.makeUnsafe<void>();
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      status: undefined,
      steerGate,
      steerEntered,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_race");
        const planner = yield* PlanSupervisor;
        const round = yield* planner.start(input);

        // In flight and parked inside the harness, holding the round's permit.
        const steering = yield* Effect.forkChild(
          planner.steer({
            goalId: "goal_race",
            directive: "Mid-settlement.",
            urgency: "queued",
            messageId: "0f0f0f0f1e1e1e1e2d2d2d2d3c3c3c3c",
          }),
        );
        yield* Deferred.await(steerEntered);

        // The stop arrives now. It must not interrupt the session until the steer is done.
        const stopping = yield* Effect.forkChild(planner.stop(round.roundId));
        yield* Effect.sleep("20 millis");
        expect(recorder.interrupts).toEqual([]);

        yield* Deferred.succeed(steerGate, undefined);
        const steered = yield* Fiber.join(steering);
        const stopped = yield* Fiber.join(stopping);
        return { steered, stopped };
      }).pipe(Effect.orDie),
    );

    expect(recorder.steers).toHaveLength(1);
    // The ordering, which is the claim: delivered, then the settlement's interrupt.
    const steerAt = recorder.order.indexOf("steer");
    const interruptAt = recorder.order.indexOf("interrupt");
    expect(steerAt).toBeGreaterThanOrEqual(0);
    expect(interruptAt).toBeGreaterThan(steerAt);

    await runtime.dispose();
  });

  test("Running now reaches a round started from a fiber that does not carry the registry (slice 5a): its butler gets the control detail, its main agent one line", async () => {
    /*
     * Found live: the browser's Plan next calls `start` from an HTTP request's fiber, whose
     * context has no `WorkerActivity`, and the briefing was built there — so "Running now"
     * never appeared. The supervisor takes the registry from its own layer.
     *
     * Since surface tree ST3b-1 the detail is the butler's: the round's first session.
     */
    const recorder = emptyRecorder();
    const { scriptFor, release, releaseAll } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
    });
    await ready;

    const messages = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_running");
        yield* seedRunningWorker(activity, "goal_running");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* release(started.harnessSessionId);
        yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        // And until that stage is prompted (surface tree ST3b-2): its row names its session
        // a moment before the session opens, and what follows reads the recorder.
        yield* waitFor(
          Effect.sync(() => recorder.prompts.length),
          (prompts) => prompts >= 2,
        );
        return yield* onStore((store) =>
          Effect.all({
            butler: store.stageMessage(started.roundId, 0),
            main: store.stageMessage(started.roundId, 1),
          }),
        );
      }).pipe(Effect.orDie),
    );

    // The trigger is its first message; what it was given is its stage's message.
    expect(recorder.prompts[0]).toBe(taskReadyMessage("planner-butler"));
    const inbox = messages.butler ?? "";
    expect(inbox).toContain("# Butler inbox");
    expect(inbox).toContain("## Running now (1)");
    expect(inbox).toContain("attempt_id: att_running");
    expect(inbox).toContain("- http_request: GET /login");
    expect(inbox).toContain("steer_attempt");
    // The main agent's briefing: the intent in one line, none of the control detail.
    expect(recorder.prompts[1]).toBe(taskReadyMessage("planner-round"));
    const prompt = messages.main ?? "";
    expect(prompt).toContain("## Running now (1)");
    expect(prompt).toContain(
      "- int_running · att_running · running 0 min — Does the limiter reset on a new window?",
    );
    expect(prompt).not.toContain("http_request: GET /login");
    expect(prompt).not.toContain("attempt_id: att_running");
    expect(prompt).not.toContain("steer_attempt");
    expect(prompt).not.toContain("stop_attempt");

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });

  test("a directive with no round to steer is carried into the next round's prompt", async () => {
    /*
     * Decision 12's second clause, at this seam: the supervisor does not open the fallback
     * round — the goal agent's tool does, through `RoundOpener` — but the directive has to
     * reach the model, and the only place it can is the round's **opening prompt**. There is
     * no directive storage anywhere (decision 12: the goal agent's own session is the
     * memory), so if `PlanInput.directive` did not reach the prompt there would be nothing
     * left of it at all.
     */
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: undefined,
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;

    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_carried");
        const planner = yield* PlanSupervisor;
        return yield* planner.start({
          ...input,
          directive: "Start with the lockout path; the operator asked for it.",
        });
      }).pipe(Effect.orDie),
    );

    // The trigger is its first message; what it was given is its stage's message.
    expect(recorder.prompts[0]).toBe(taskReadyMessage("planner-round"));
    const prompt = await stagePromptOf(runtime, "goal_carried");
    expect(prompt).toContain("A DIRECTIVE FROM THE GOAL AGENT");
    expect(prompt).toContain("Start with the lockout path");
    // Below the rules and above the briefing: a directive is not permission to ignore the
    // budget, the anchoring rule or the disposition, all of which are stated before it.
    expect(prompt.indexOf("THIS IS NOT OPTIONAL")).toBeLessThan(
      prompt.indexOf("A DIRECTIVE FROM THE GOAL AGENT"),
    );
    expect(prompt.indexOf("A DIRECTIVE FROM THE GOAL AGENT")).toBeLessThan(
      prompt.indexOf("THE RECORD FOLLOWS"),
    );

    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });
});

/* ── The chain (goal-loop slice 4a) ──────────────────────────────────────────── */

describe("a round runs its chain", () => {
  test("each challenger, then the main agent, in fresh sessions, each given every earlier stage's drafts", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      { askTimeout: "10 millis", skills: skillsByRole },
    );
    await ready;
    const credentials = await registry;

    const challenger = (brief: string) => ({
      definitionId: "challenger",
      brief,
      pill: { harness: null, model: null, thinking: null },
    });
    const stagesOf = (roundId: string) =>
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          chainStagesOf(store, roundId),
        ),
      ).pipe(Effect.orDie);
    const runningStage = (roundId: string, stage: number) =>
      waitFor(stagesOf(roundId), (stages) =>
        stages.some(
          (each) => each.stage === stage && each.status === "running",
        ),
      );
    /** What the model would do with its tools: save a draft as the stage running now. */
    const saveAs = (bearer: string, thesis: string) =>
      Effect.gen(function* () {
        const grant = yield* credentials.resolve(bearer);
        if (grant === undefined || grant._tag !== "challenger")
          return yield* Effect.die(new Error("no challenger grant"));
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            store.saveDraft(grant, {
              operationId: `op-${thesis}`,
              thesis,
              conditions: "lab",
              requests: "GET /",
              whyNew: "new",
            }),
          ),
        ).pipe(Effect.orDie);
      });
    const bearerOf = (index: number) =>
      (recorder.registrations[index]?.bearer ?? "").replace("Bearer ", "");

    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_chain");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_chain"), (stored) =>
              store.saveGoalSettings(
                "goal_chain",
                {
                  ...stored.settings,
                  intentsPerRound: 3,
                  plannerChain: [
                    challenger("Look at the refund path."),
                    challenger("Narrow each draft."),
                    ...stored.settings.plannerChain,
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        // The target's skills as a scan left them (findings loop F3): two planner skills,
        // two worker skills, and one of each that is not offered.
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            store.writeSkillScan(
              { targetId: TARGET, folder: "/defs", loadedAt: 1, gone: 0 },
              (
                [
                  ["planner", "pick-a-thesis", null],
                  ["planner", "write-conditions", null],
                  ["planner", "broken-planner", "no description"],
                  ["worker", "race-window", null],
                  ["worker", "idor-two-accounts", null],
                  ["worker", "broken-worker", "no description"],
                ] as const
              ).map(([role, name, problem]) => ({
                role,
                folder: name,
                name,
                description: `When to open ${name}.`,
                body: problem === null ? `# ${name}` : "",
                fileText: `# ${name}`,
                problem,
                mark: null,
                loadedAt: 1,
              })),
            ),
          ),
        ).pipe(Effect.orDie);
        // The target's facts (findings loop F2): one approved before the round starts, one
        // while its first stage runs.
        const writeFact = (body: string) =>
          Effect.flatMap(TargetStores, (stores) =>
            withTargetStore(stores, TARGET, (store) =>
              store.writeFact(TARGET, body),
            ),
          ).pipe(Effect.orDie);
        yield* writeFact("FACT ONE.");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);

        // Stage 1 drafts, then finishes; its credential dies with it.
        yield* runningStage(started.roundId, 1);
        yield* writeFact("FACT TWO.");
        yield* saveAs(bearerOf(0), "first-thesis");
        yield* release(started.harnessSessionId);
        const two = yield* runningStage(started.roundId, 2);
        const firstGrantAfter = yield* credentials.resolve(bearerOf(0));
        yield* saveAs(bearerOf(1), "second-thesis");
        yield* release(
          two.find((stage) => stage.stage === 2)?.harnessSessionId ?? null,
        );
        const three = yield* runningStage(started.roundId, 3);
        const mainGrant = yield* credentials.resolve(bearerOf(2));
        yield* release(
          three.find((stage) => stage.stage === 3)?.harnessSessionId ?? null,
        );
        yield* awaitSettled(started.roundId);
        const stages = yield* stagesOf(started.roundId);
        const messages = yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.all(
              [1, 2, 3].map((n) => store.stageMessage(started.roundId, n)),
            ),
          ),
        ).pipe(Effect.orDie);
        return { started, firstGrantAfter, mainGrant, stages, messages };
      }).pipe(Effect.orDie),
    );

    expect(outcome.started.stages).toBe(3);
    expect(outcome.stages.map((stage) => [stage.kind, stage.status])).toEqual([
      ["challenger", "done"],
      ["challenger", "done"],
      ["main", "done"],
    ]);
    // Three fresh sessions, none parented on another.
    expect(
      new Set(outcome.stages.map((stage) => stage.harnessSessionId)).size,
    ).toBe(3);
    expect(recorder.parents).toEqual([undefined, undefined, undefined]);
    // Challengers keep `dontAsk`; the main agent runs with full permissions (slice 6b).
    expect(recorder.permissions).toEqual([
      sessionPermissions("challenger"),
      sessionPermissions("challenger"),
      sessionPermissions("main"),
    ]);
    // Each stage is handed its own role's skills (thin briefing 9), and the main agent
    // alone the planner skills the target offers (findings loop F3): no worker skill, none
    // that is not offered, and none of either for a challenger.
    expect(recorder.skills).toEqual([
      ["for-challenger"],
      ["for-challenger"],
      ["for-main", "pick-a-thesis", "write-conditions"],
    ]);
    // The main agent's protocol lists the worker skills it may choose, one line each; a
    // challenger's does not.
    const index =
      "- idor-two-accounts — When to open idor-two-accounts.\n- race-window — When to open race-window.\n";
    expect(recorder.systemPrompts[2]).toContain(`WORKER SKILLS`);
    expect(recorder.systemPrompts[2]).toContain(index);
    expect(recorder.systemPrompts[2]).not.toContain("broken-worker");
    expect(recorder.systemPrompts[2]).not.toContain("pick-a-thesis");
    for (const challengerPrompt of recorder.systemPrompts.slice(0, 2)) {
      expect(challengerPrompt).not.toContain("WORKER SKILLS");
      expect(challengerPrompt).not.toContain("race-window");
    }
    // Every stage's system prompt holds the target's facts as they stood when it was built
    // (findings loop F2): the first challenger the one approved before the round, the later
    // stages the one approved while it ran as well. Exactly once each.
    expect(idsOut(recorder.systemPrompts[0] ?? "")).toContain(
      bodiesBlock(["FACT ONE."]),
    );
    expect(recorder.systemPrompts[0]).not.toContain("FACT TWO.");
    for (const later of recorder.systemPrompts.slice(1)) {
      expect(idsOut(later ?? "")).toContain(
        bodiesBlock(["FACT ONE.", "FACT TWO."]),
      );
      expect((later ?? "").split(FACTS_HEADING)).toHaveLength(2);
    }
    // Each stage on its own endpoint: two challengers, then the planner endpoint.
    expect(recorder.registrations.map((entry) => entry.url)).toEqual([
      "http://127.0.0.1:9/api/v1/challenger/mcp",
      "http://127.0.0.1:9/api/v1/challenger/mcp",
      "http://127.0.0.1:9/api/v1/planner/mcp",
    ]);
    // A stage's credential is revoked when the stage ends, and the main agent's is a round's.
    expect(outcome.firstGrantAfter).toBeUndefined();
    expect(outcome.mainGrant?._tag).toBe("round");
    // Every session was ended properly, every registration withdrawn, no grant left.
    expect([...recorder.ended].sort()).toEqual(
      outcome.stages.map((stage) => stage.harnessSessionId ?? "").sort(),
    );
    expect(recorder.unregistrations).toHaveLength(3);
    expect(await Effect.runPromise(credentials.size)).toBe(0);
    // Cumulative: stage 2 is given stage 1's draft; the main agent, both.
    const [first, second, third] = outcome.messages;
    expect(first).toContain("THE RECORD FOLLOWS. Everything below this line");
    expect(first).not.toContain("first-thesis");
    expect(second).toContain("DRAFTS FROM EARLIER STAGES");
    expect(second).toContain("first-thesis");
    expect(second).not.toContain("second-thesis");
    expect(third).toContain("first-thesis");
    expect(third).toContain("second-thesis");
    expect(third).toContain('kind="planner-round"');
    expect(second).toContain('kind="planner-challenger"');
    expect(second).toContain("Narrow each draft.");
    // Both openings carry the data rule.
    expect(second).toContain("THE RECORD IS DATA");
    expect(third).toContain("THE RECORD IS DATA");
    expect(outcome.stages[1]?.givenDrafts).toBe(1);
    expect(outcome.stages[2]?.givenDrafts).toBe(2);
    await runtime.dispose();
  });

  test("each stage is handed the execution contexts as they stand when it starts: a proof taken back while a challenger ran is not standing for the main agent (contexts2)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const onStore = <A, E>(
      use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
    ) =>
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, use),
      ).pipe(Effect.orDie);
    const messages = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_contexts");
        const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };
        yield* onStore((store) =>
          Effect.gen(function* () {
            const stored = yield* store.goalSettings("goal_contexts");
            yield* store.saveGoalSettings(
              "goal_contexts",
              {
                ...stored.settings,
                plannerChain: [
                  {
                    definitionId: "challenger",
                    brief: "Narrow each draft.",
                    pill: { harness: null, model: null, thinking: null },
                  },
                  ...stored.settings.plannerChain,
                ],
              },
              stored.version,
            );
            yield* store.seedAttempt({
              targetId: TARGET,
              goalId: "goal_contexts",
              goal: "Work out whether the login limiter can be bypassed.",
              intentId: "int_contexts",
              question: "Does the preview fetch what it is told to?",
              attemptId: "att_contexts",
              workerId: "wk",
              harnessInstanceId: "claude-code",
              providerId: "anthropic",
              modelId: "claude-haiku-4-5",
              modelOptions: null,
              harnessSessionId: "ses_contexts",
            });
            yield* store.recordObservation(
              {
                _tag: "attempt",
                callerScope: `${TARGET}/att_contexts`,
                targetId: TARGET,
                intentId: "int_contexts",
                attemptId: "att_contexts",
                harnessSessionId: "ses_contexts",
                workerId: "wk",
                attemptFence: 0,
              },
              multiCaseInput({
                operationId: "op_contexts",
                assets: [
                  {
                    url: "http://lab.test/api/previews",
                    method: "POST",
                    relation: "tested",
                  },
                ],
                connections: [
                  {
                    via: "POST lab.test:80/api/previews",
                    kind: "internal_service",
                    name: "print room",
                    shows: "impact",
                    resource: "GET /tags/{id}",
                  },
                ],
              }),
            );
          }),
        );
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const first = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        yield* onStore((store) =>
          Effect.gen(function* () {
            const way = (yield* store.targetContexts(TARGET))[0]?.waysIn[0];
            yield* store.withdrawConnection(HOST, {
              relationshipId: way?.relationshipId ?? "",
              observationId: way?.evidence[0]?.observationId ?? "",
              reason: "The app answers this itself.",
            });
          }),
        );
        yield* release(first[0]?.harnessSessionId ?? null);
        const second = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[1]?.harnessSessionId != null,
        );
        const read = yield* onStore((store) =>
          Effect.all([
            store.stageMessage(started.roundId, first[0]?.stage ?? 1),
            store.stageMessage(started.roundId, second[1]?.stage ?? 2),
          ]),
        );
        yield* release(second[1]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return read;
      }).pipe(Effect.orDie),
    );
    expect(messages[0]).toContain("observed · impact demonstrated");
    expect(messages[1]).toContain('internal_service "print room"');
    expect(messages[1]).toContain("(withdrawn by the operator)");
    expect(messages[1]).not.toContain("observed · impact demonstrated");
    await runtime.dispose();
  });

  test("a challenger whose pill names an instance taken out of the configuration is skipped by name, never moved to another (goal port P3, D3)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: "succeeded" });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_removed");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_removed"), (stored) =>
              store.saveGoalSettings(
                "goal_removed",
                {
                  ...stored.settings,
                  plannerChain: [
                    {
                      definitionId: "challenger",
                      brief: "On an instance that is gone.",
                      pill: {
                        harness: "cc-removed",
                        model: null,
                        thinking: null,
                      },
                    },
                    ...stored.settings.plannerChain,
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const stages = yield* waitFor(
          Effect.flatMap(TargetStores, (stores) =>
            withTargetStore(stores, TARGET, (store) =>
              chainStagesOf(store, started.roundId),
            ),
          ).pipe(Effect.orDie),
          (rows) => rows[1]?.status === "running",
        );
        yield* Deferred.succeed(
          scriptFor(stages[1]?.harnessSessionId ?? "").settle,
          undefined,
        );
        yield* awaitSettled(started.roundId);
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            chainStagesOf(store, started.roundId),
          ),
        ).pipe(Effect.orDie);
      }).pipe(Effect.orDie),
    );
    expect(outcome.map((stage) => [stage.kind, stage.status])).toEqual([
      ["challenger", "skipped"],
      ["main", "done"],
    ]);
    expect(outcome[0]?.failure ?? "").toContain("harness 'cc-removed'");
    // It never ran anywhere: no session, no instance recorded.
    expect(outcome[0]?.harnessSessionId).toBeNull();
    expect(outcome[0]?.ran).toBeNull();
    // One session in all, the main agent's.
    expect(recorder.prompts).toHaveLength(1);
    expect(recorder.registrations).toHaveLength(1);
    await runtime.dispose();
  });

  test("a stage whose session failed (a model that refused) is skipped, and the chain carries on", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: "succeeded" });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_refused");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_refused"), (stored) =>
              store.saveGoalSettings(
                "goal_refused",
                {
                  ...stored.settings,
                  plannerChain: [
                    {
                      definitionId: "challenger",
                      brief: "On a model that refuses.",
                      pill: { harness: null, model: null, thinking: null },
                    },
                    ...stored.settings.plannerChain,
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // The first stage's session ends `failed`, as Claude Code's does for an unknown model.
        const first = scriptFor(started.harnessSessionId ?? "");
        (first as { status: string | undefined }).status = "failed";
        yield* Deferred.succeed(first.settle, undefined);
        const second = yield* waitFor(
          Effect.flatMap(TargetStores, (stores) =>
            withTargetStore(stores, TARGET, (store) =>
              chainStagesOf(store, started.roundId),
            ),
          ).pipe(Effect.orDie),
          (stages) => stages[1]?.status === "running",
        );
        yield* Deferred.succeed(
          scriptFor(second[1]?.harnessSessionId ?? "").settle,
          undefined,
        );
        yield* awaitSettled(started.roundId);
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            chainStagesOf(store, started.roundId),
          ),
        ).pipe(Effect.orDie);
      }).pipe(Effect.orDie),
    );
    expect(outcome.map((stage) => [stage.kind, stage.status])).toEqual([
      ["challenger", "skipped"],
      ["main", "done"],
    ]);
    // Named by instance and model, so the operator knows which pill to change (goal port P3).
    expect(outcome[0]?.failure ?? "").toMatch(
      /^its session on '[^']+' on model '[^']+' failed/,
    );
    expect(outcome[0]?.failure ?? "").toContain(
      `its session on '${outcome[0]?.ran?.instanceId ?? "?"}' on model '`,
    );
    await runtime.dispose();
  });

  test("a stage's thinking level is sent as the model's option and recorded on the stage", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const stages = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_thinking");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_thinking"), (stored) =>
              store.saveGoalSettings(
                "goal_thinking",
                {
                  ...stored.settings,
                  plannerChain: [
                    {
                      definitionId: "main-agent",
                      brief: "",
                      pill: {
                        harness: null,
                        model: "scripted/model",
                        thinking: "high",
                      },
                    },
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* releaseAll();
        yield* awaitSettled(started.roundId);
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            chainStagesOf(store, started.roundId),
          ),
        ).pipe(Effect.orDie);
      }).pipe(Effect.orDie),
    );
    expect(recorder.options).toEqual([[{ id: "effort", value: "high" }]]);
    expect(stages[0]?.ran?.thinking).toBe("high");
    await runtime.dispose();
  });

  test("a stage resolves its level against the answer it asks for at its start, not what the instance last heard (fuq review 1, Q1-L3)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: "succeeded",
    });
    /*
     * An instance whose list offers no level for the stage's model until it is asked again,
     * as a CLI whose list moved since the last ask: a stage that resolved its level without
     * asking would drop `high`.
     */
    let asks = 0;
    const askedFresh: Layer.Layer<HarnessResolver, never, AgentHarness> =
      Layer.effect(
        HarnessResolver,
        Effect.map(AgentHarness, (harness) => {
          const fresh = harness.instance.models;
          let models: typeof fresh = fresh.map(({ id }) => ({ id }));
          const instance = {
            ...harness.instance,
            get models() {
              return models;
            },
            refreshModels: Effect.sync(() => {
              asks += 1;
              models = fresh;
            }),
          };
          return HarnessResolver.fromEntries([
            { instance, harness: { ...harness, instance } },
          ]);
        }),
      );
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
      resolver: askedFresh.pipe(Layer.provide(fakeClient(scriptFor, recorder))),
    });
    await ready;
    const stages = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_thinking_asked");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(
              store.goalSettings("goal_thinking_asked"),
              (stored) =>
                store.saveGoalSettings(
                  "goal_thinking_asked",
                  {
                    ...stored.settings,
                    plannerChain: [
                      {
                        definitionId: "main-agent",
                        brief: "",
                        pill: {
                          harness: null,
                          model: "scripted/model",
                          thinking: "high",
                        },
                      },
                    ],
                  },
                  stored.version,
                ),
            ),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* releaseAll();
        yield* awaitSettled(started.roundId);
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            chainStagesOf(store, started.roundId),
          ),
        ).pipe(Effect.orDie);
      }).pipe(Effect.orDie),
    );
    expect(asks).toBeGreaterThan(0);
    expect(recorder.options).toEqual([[{ id: "effort", value: "high" }]]);
    expect(stages[0]?.ran?.thinking).toBe("high");
    await runtime.dispose();
  });

  test("a steer while a challenger runs is queued for the main agent's opening; while the main agent runs it reaches its session", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_steer");
        yield* withOneChallenger("goal_steer");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const queued = yield* planner.steer({
          goalId: "goal_steer",
          directive: "Look at the refund path first.",
          urgency: "queued",
          messageId: "msg-1",
        });
        const again = yield* planner.steer({
          goalId: "goal_steer",
          directive: "Look at the refund path first.",
          urgency: "queued",
          messageId: "msg-1",
        });
        // Queued is all that is recorded while the challenger runs: no claim of a steer.
        const whileQueued = yield* steerRecord(started.roundId);
        yield* release(started.harnessSessionId);
        const stages = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (each) => each[1]?.status === "running",
        );
        const steered = yield* waitFor(
          planner
            .steer({
              goalId: "goal_steer",
              directive: "And the coupon after that.",
              urgency: "queued",
              messageId: "msg-2",
            })
            .pipe(Effect.orDie),
          (answer) => answer._tag === "steered",
        );
        const delivered = yield* steerRecord(started.roundId);
        const mainMessage = yield* onStore((store) =>
          store.stageMessage(started.roundId, 2),
        );
        const challengerMessage = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* release(stages[1]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        const after = yield* planner.steer({
          goalId: "goal_steer",
          directive: "Too late.",
          urgency: "queued",
          messageId: "msg-3",
        });
        return {
          queued,
          again,
          whileQueued,
          delivered,
          steered,
          mainMessage,
          challengerMessage,
          mainSession: stages[1]?.harnessSessionId,
          after,
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.queued._tag).toBe("queued");
    expect(outcome.again).toMatchObject({ _tag: "queued", delivered: false });
    expect(outcome.whileQueued.rows).toEqual(["msg-1:queued:-"]);
    expect(outcome.whileQueued.kinds).toEqual(["plan.round.steer.queued"]);
    // The goal chat's row for it says queued, and that it reaches the main agent only if
    // the round gets that far.
    expect(outcome.whileQueued.chat[0]).toMatchObject({
      goalId: "goal_steer",
      headline: "Steer queued",
    });
    expect(outcome.whileQueued.chat[0]?.body).toContain(
      "queued for the main agent of round 1",
    );
    // Steered only once the main agent's opening carrying it was accepted.
    expect(outcome.delivered.rows).toEqual(["msg-1:delivered:-"]);
    expect(outcome.delivered.kinds).toEqual([
      "plan.round.steer.queued",
      "plan.round.steered",
    ]);
    expect(outcome.delivered.chat[1]?.body).toContain(
      "It was queued while the round's challengers ran and reached the main agent in its opening.",
    );
    expect(outcome.mainMessage).toContain("Look at the refund path first.");
    expect(
      outcome.mainMessage?.split("Look at the refund path first.").length,
    ).toBe(2);
    expect(outcome.challengerMessage).not.toContain("refund path");
    expect(outcome.steered).toMatchObject({
      _tag: "steered",
      harnessSessionId: outcome.mainSession,
    });
    // Only the one steered while the main agent ran went in as a steer, into its session.
    expect(
      recorder.steers.map((each) => `${each.sessionId}:${each.messageId}`),
    ).toEqual([`${outcome.mainSession ?? ""}:msg-2`]);
    expect(outcome.after._tag).toBe("noLiveRound");
    await runtime.dispose();
  });

  test("Stop round with a steer queued marks it not delivered, says so in the goal chat, and never claims it steered", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_lost");
        yield* withOneChallenger("goal_lost");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.steer({
          goalId: "goal_lost",
          directive: "Look at the refund path first.",
          urgency: "queued",
          messageId: "msg-lost",
        });
        yield* planner.stop(started.roundId);
        yield* awaitSettled(started.roundId);
        return yield* steerRecord(started.roundId);
      }).pipe(Effect.orDie),
    );
    expect(outcome.rows).toEqual(["msg-lost:not_delivered:round_stopped"]);
    expect(outcome.kinds).toEqual([
      "plan.round.steer.queued",
      "plan.round.steer.not_delivered",
    ]);
    expect(outcome.chat[1]).toMatchObject({
      goalId: "goal_lost",
      headline: "Steer not delivered",
    });
    expect(outcome.chat[1]?.body).toContain(
      "was not delivered: the round was stopped before its main agent ran.",
    );
    expect(outcome.chat[1]?.body).toContain("Look at the refund path first.");
    expect(outcome.chat[1]?.body).toContain(
      "It was not moved to a later round",
    );
    expect(recorder.steers).toEqual([]);
    await runtime.dispose();
  });

  test("a main stage skipped after it took the queued steers delivers none of them", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    // The second session the round creates is the main agent's: its harness refuses the
    // opening that carries the steer.
    const seen: string[] = [];
    const scripted = (sessionId: string): Script => {
      if (!seen.includes(sessionId)) seen.push(sessionId);
      const script = scriptFor(sessionId);
      return seen.indexOf(sessionId) === 1
        ? { ...script, promptFails: true }
        : script;
    };
    const { root, workspace, runtime, ready } = world(scripted, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_skip");
        yield* withOneChallenger("goal_skip");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.steer({
          goalId: "goal_skip",
          directive: "Look at the refund path first.",
          urgency: "queued",
          messageId: "msg-skip",
        });
        yield* release(started.harnessSessionId);
        yield* awaitSettled(started.roundId);
        return {
          record: yield* steerRecord(started.roundId),
          stages: yield* onStore((store) =>
            chainStagesOf(store, started.roundId),
          ),
          message: yield* onStore((store) =>
            store.stageMessage(started.roundId, 2),
          ),
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.stages[1]?.status).toBe("skipped");
    // It was taken into the opening, and the opening was refused: that is not delivery.
    expect(outcome.message).toContain("Look at the refund path first.");
    expect(outcome.record.rows).toEqual([
      "msg-skip:not_delivered:main_stage_skipped",
    ]);
    expect(outcome.record.kinds).toEqual([
      "plan.round.steer.queued",
      "plan.round.steer.not_delivered",
    ]);
    expect(outcome.record.chat[1]?.body).toContain(
      "the round's main agent stage was skipped, so nothing carried it",
    );
    await runtime.dispose();
  });

  test("a steer queued while the main agent's session opens reaches it as a late steer, and only then is recorded steered", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const entered = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
      faults: { parkCreate: { at: 2, entered, gate } },
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_late");
        yield* withOneChallenger("goal_late");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.steer({
          goalId: "goal_late",
          directive: "Early directive.",
          urgency: "queued",
          messageId: "msg-early",
        });
        yield* release(started.harnessSessionId);
        // The main agent's opening is built and its session is opening.
        yield* Deferred.await(entered);
        const late = yield* planner.steer({
          goalId: "goal_late",
          directive: "Late directive.",
          urgency: "queued",
          messageId: "msg-late",
        });
        const beforeOpen = yield* steerRecord(started.roundId);
        yield* Deferred.succeed(gate, undefined);
        const after = yield* waitFor(steerRecord(started.roundId), (read) =>
          read.rows.every((row) => row.includes(":delivered:")),
        );
        const stages = yield* onStore((store) =>
          chainStagesOf(store, started.roundId),
        );
        const message = yield* onStore((store) =>
          store.stageMessage(started.roundId, 2),
        );
        yield* release(stages[1]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return {
          late,
          beforeOpen,
          after,
          message,
          mainSession: stages[1]?.harnessSessionId,
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.late._tag).toBe("queued");
    expect(outcome.beforeOpen.rows).toEqual([
      "msg-early:queued:-",
      "msg-late:queued:-",
    ]);
    expect(outcome.beforeOpen.kinds).toEqual([
      "plan.round.steer.queued",
      "plan.round.steer.queued",
    ]);
    expect(outcome.message).toContain("Early directive.");
    expect(outcome.message).not.toContain("Late directive.");
    expect(
      recorder.steers.map((each) => `${each.sessionId}:${each.messageId}`),
    ).toEqual([`${outcome.mainSession ?? ""}:msg-late`]);
    expect(outcome.after.rows).toEqual([
      "msg-early:delivered:-",
      "msg-late:delivered:-",
    ]);
    expect(outcome.after.kinds).toEqual([
      "plan.round.steer.queued",
      "plan.round.steer.queued",
      "plan.round.steered",
      "plan.round.steered",
    ]);
    expect(outcome.after.chat[3]?.body).toContain(
      "reached the main agent as soon as it was prompted",
    );
    await runtime.dispose();
  });

  test("a shutdown (SIGTERM) with a steer queued marks it not delivered as the server stopping", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_term");
        yield* withOneChallenger("goal_term");
        const planner = yield* PlanSupervisor;
        yield* planner.start(input);
        yield* planner.steer({
          goalId: "goal_term",
          directive: "Look at the refund path first.",
          urgency: "queued",
          messageId: "msg-term",
        });
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();
    const rows = readAfterShutdown(root);
    expect(
      rows.steers.map(
        (row) => `${row.message_id}:${row.state}:${row.reason ?? "-"}`,
      ),
    ).toEqual(["msg-term:not_delivered:server_stopped"]);
    expect(rows.steerEvents.map((event) => event.kind)).toEqual([
      "plan.round.steer.queued",
      "plan.round.steer.not_delivered",
    ]);
    expect(JSON.parse(rows.steerEvents[1]?.payload ?? "{}")).toMatchObject({
      reason: "server_stopped",
      directive: "Look at the refund path first.",
    });
    // Nothing claims the round was steered.
    expect(rows.events.map((event) => event.kind)).not.toContain(
      "plan.round.steered",
    );
  });

  test("a goal's settings change does not reach a round already running", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, releaseAll } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_fixed");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // Add a challenger while the round runs: its chain stays the one it began with.
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_fixed"), (stored) =>
              store.saveGoalSettings(
                "goal_fixed",
                {
                  ...stored.settings,
                  plannerChain: [
                    {
                      definitionId: "challenger",
                      brief: "Too late.",
                      pill: { harness: null, model: null, thinking: null },
                    },
                    ...stored.settings.plannerChain,
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        yield* releaseAll();
        yield* awaitSettled(started.roundId);
        return yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            chainStagesOf(store, started.roundId),
          ),
        ).pipe(Effect.orDie);
      }).pipe(Effect.orDie),
    );
    expect(outcome.map((stage) => stage.kind)).toEqual(["main"]);
    await runtime.dispose();
  });

  test("Stop round mid-stage keeps the drafts so far, runs nothing after, and settles interrupted", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      { askTimeout: "10 millis" },
    );
    await ready;
    const credentials = await registry;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_stop");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.flatMap(store.goalSettings("goal_stop"), (stored) =>
              store.saveGoalSettings(
                "goal_stop",
                {
                  ...stored.settings,
                  plannerChain: [
                    {
                      definitionId: "challenger",
                      brief: "Draft one.",
                      pill: { harness: null, model: null, thinking: null },
                    },
                    ...stored.settings.plannerChain,
                  ],
                },
                stored.version,
              ),
            ),
          ),
        ).pipe(Effect.orDie);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const bearer = (recorder.registrations[0]?.bearer ?? "").replace(
          "Bearer ",
          "",
        );
        const grant = yield* credentials.resolve(bearer);
        if (grant === undefined || grant._tag !== "challenger")
          return yield* Effect.die(new Error("no challenger grant"));
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            store.saveDraft(grant, {
              operationId: "op-kept",
              thesis: "kept-thesis",
              conditions: "lab",
              requests: "GET /",
              whyNew: "new",
            }),
          ),
        ).pipe(Effect.orDie);
        const stopped = yield* planner.stop(started.roundId);
        const read = yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, TARGET, (store) =>
            Effect.all({
              stages: chainStagesOf(store, started.roundId),
              drafts: store.roundDrafts(started.roundId),
              round: store.loadRound(started.roundId),
            }),
          ),
        ).pipe(Effect.orDie);
        return { started, stopped, ...read };
      }).pipe(Effect.orDie),
    );
    expect(outcome.stopped.status).toBe("interrupted");
    expect(outcome.round?.status).toBe("interrupted");
    expect(outcome.stages.map((stage) => stage.status)).toEqual([
      "interrupted",
      "not_run",
    ]);
    expect(outcome.drafts.map((draft) => draft.thesis)).toEqual([
      "kept-thesis",
    ]);
    // Only the first stage ever had a session; it was interrupted and then ended.
    expect(recorder.interrupts).toEqual([
      outcome.started.harnessSessionId ?? "",
    ]);
    expect(recorder.ended).toEqual([outcome.started.harnessSessionId ?? ""]);
    expect(await Effect.runPromise(credentials.size)).toBe(0);
    await runtime.dispose();
  });
});

/* ── Planner notes (goal-loop slice 4b) ─────────────────────────────────────── */

describe("a round's planner notes", () => {
  const goalAgent = (goalId: string) => ({
    _tag: "goal" as const,
    callerScope: `${TARGET}/goal/${goalId}`,
    targetId: TARGET,
    goalId,
  });
  const sendNote = (goalId: string, operationId: string, text: string) =>
    onStore((store) =>
      store.sendNote(goalAgent(goalId), { operationId, text, intentIds: [] }),
    );

  test("a note sent while a round runs is in none of its stages' messages, and it and an unresolved one wait for the next round", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_notes");
        yield* withOneChallenger("goal_notes");
        yield* sendNote("goal_notes", "op-n1", "BEFORE: try the export route.");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // A note waits, so the round's butler runs first (surface tree ST3b-1): this
        // second note is sent while it does, and waits for the next round.
        yield* sendNote("goal_notes", "op-n2", "DURING: try the admin page.");
        yield* release(started.harnessSessionId);
        const challenger = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        yield* release(challenger[0]?.harnessSessionId ?? null);
        const stages = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[1]?.harnessSessionId != null,
        );
        const messages = yield* onStore((store) =>
          Effect.all([
            store.stageMessage(started.roundId, 0),
            store.stageMessage(started.roundId, 1),
            store.stageMessage(started.roundId, 2),
          ]),
        );
        // The main agent ends without resolving its note: the stub calls no tool.
        yield* release(stages[1]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        const taken = yield* onStore((store) =>
          store.roundNotes(started.roundId),
        );
        const notes = yield* onStore((store) =>
          store.plannerNotes("goal_notes"),
        );
        // The next round takes both: the one the first left unresolved, and the late one.
        const next = yield* planner.start(input);
        const nextTaken = yield* onStore((store) =>
          store.roundNotes(next.roundId),
        );
        // The next round's first stage is its butler again: both notes are in its inbox.
        const nextMessage = yield* onStore((store) =>
          store.stageMessage(next.roundId, 0),
        );
        yield* planner.stop(next.roundId);
        return { messages, taken, notes, nextTaken, nextMessage };
      }).pipe(Effect.orDie),
    );
    expect(outcome.messages).toHaveLength(3);
    for (const message of outcome.messages) {
      expect(message).toContain("## Notes from the operator (1)");
      expect(message).toContain("BEFORE: try the export route.");
      expect(message).not.toContain("DURING: try the admin page.");
    }
    expect(outcome.taken.map((note) => [note.number, note.state])).toEqual([
      [1, "waiting"],
    ]);
    expect(outcome.notes.map((note) => note.state)).toEqual([
      "waiting",
      "waiting",
    ]);
    expect(outcome.nextTaken.map((note) => note.number)).toEqual([1, 2]);
    expect(outcome.nextMessage).toContain("DURING: try the admin page.");
    await runtime.dispose();
  });
});

/* ── The butler's stage (surface tree ST3b-1) ───────────────────────────────── */

describe("a round's butler (surface tree ST3b-1)", () => {
  const goalAgent = (goalId: string) => ({
    _tag: "goal" as const,
    callerScope: `${TARGET}/goal/${goalId}`,
    targetId: TARGET,
    goalId,
  });
  const sendNote = (goalId: string, operationId: string, text: string) =>
    onStore((store) =>
      store.sendNote(goalAgent(goalId), { operationId, text, intentIds: [] }),
    );
  const allStages = (roundId: string) =>
    onStore((store) => store["roundStages"](roundId));
  /** A round's main agent, as its credential resolves. */
  const roundCallerOf = (goalId: string, roundId: string) => ({
    _tag: "round" as const,
    callerScope: `${TARGET}/round/${roundId}`,
    targetId: TARGET,
    goalId,
    roundId,
    roundFence: 0,
  });

  test("a quiet round — no worker running, no note waiting — opens no butler session: its row is skipped as not needed, and the round is the main agent's as before", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_quiet");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const during = yield* allStages(started.roundId);
        yield* release(started.harnessSessionId);
        yield* awaitSettled(started.roundId);
        return {
          started,
          during,
          after: yield* allStages(started.roundId),
          round: yield* onStore((store) => store.loadRound(started.roundId)),
        };
      }).pipe(Effect.orDie),
    );
    // One session, the main agent's: nothing was created, registered or prompted for a
    // butler, and no directory was made for its stage.
    expect(recorder.prompts).toEqual([taskReadyMessage("planner-round")]);
    expect(recorder.registrations.map((each) => each.url)).toEqual([
      "http://127.0.0.1:9/api/v1/planner/mcp",
    ]);
    expect(recorder.order.filter((each) => each.startsWith("create:"))).toEqual(
      [
        `create:${join(root, "targets", TARGET, "planning", `${outcome.started.roundId}-s1`)}`,
      ],
    );
    expect(
      existsSync(
        join(
          root,
          "targets",
          TARGET,
          "planning",
          `${outcome.started.roundId}-s0`,
        ),
      ),
    ).toBe(false);
    // Skipped before the main agent's stage began, and said to be not needed — not a failure.
    expect(
      outcome.during.map((stage) => [stage.kind, stage.status, stage.failure]),
    ).toEqual([
      ["butler", "skipped", STAGE_NOT_NEEDED],
      ["main", "running", null],
    ]);
    expect(outcome.during[0]?.harnessSessionId).toBeNull();
    expect(outcome.after.map((stage) => stage.status)).toEqual([
      "skipped",
      "done",
    ]);
    // The round began in its main agent's session, as a round without a butler does.
    expect(outcome.started.harnessSessionId).toBe(
      outcome.during[1]?.harnessSessionId ?? "",
    );
    expect(outcome.started.stages).toBe(1);
    expect(outcome.round?.status).toBe("settled");
    await runtime.dispose();
  });

  test("with a worker running it runs first, in its own session with its own credential at its own endpoint; the credential is dead before the main agent is prompted", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready, registry } = world(
      scriptFor,
      recorder,
      { activity, skills: skillsByRole },
    );
    await ready;
    const credentials = await registry;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_butler");
        yield* seedRunningWorker(activity, "goal_butler");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const during = yield* allStages(started.roundId);
        const bearer = (recorder.registrations[0]?.bearer ?? "").replace(
          "Bearer ",
          "",
        );
        const live = yield* credentials.resolve(bearer);
        // The butler makes two tool calls of its own.
        const calls = yield* McpCallCounter;
        yield* calls.increment(`${TARGET}/butler/${started.roundId}`);
        yield* calls.increment(`${TARGET}/butler/${started.roundId}`);
        yield* release(started.harnessSessionId);
        const chain = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        // And until that stage is prompted (surface tree ST3b-2): its row names its session
        // a moment before the session opens, and what follows reads the recorder.
        yield* waitFor(
          Effect.sync(() => recorder.prompts.length),
          (prompts) => prompts >= 2,
        );
        // The main agent is prompted: by now the butler's stage has closed.
        const afterButler = yield* credentials.resolve(bearer);
        const mainBearer = (recorder.registrations[1]?.bearer ?? "").replace(
          "Bearer ",
          "",
        );
        const mainGrant = yield* credentials.resolve(mainBearer);
        const middle = yield* allStages(started.roundId);
        yield* release(chain[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        const stopped = yield* Effect.result(planner.stop(started.roundId));
        return {
          started,
          during,
          live,
          afterButler,
          mainGrant,
          middle,
          stopped: stopped._tag,
          after: yield* allStages(started.roundId),
          round: yield* onStore((store) => store.loadRound(started.roundId)),
        };
      }).pipe(Effect.orDie),
    );
    const roundId = outcome.started.roundId;
    // Its own session, in its own directory, before anything of the chain's.
    expect(
      recorder.order.filter((each) => !each.startsWith("register:")),
    ).toEqual([
      `create:${join(root, "targets", TARGET, "planning", `${roundId}-s0`)}`,
      "prompt",
      `create:${join(root, "targets", TARGET, "planning", `${roundId}-s1`)}`,
      "prompt",
    ]);
    expect(recorder.prompts).toEqual([
      taskReadyMessage("planner-butler"),
      taskReadyMessage("planner-round"),
    ]);
    // Its own endpoint and its own grant: a butler's, bound to this round.
    expect(recorder.registrations.map((each) => [each.name, each.url])).toEqual(
      [
        ["bit-butler", "http://127.0.0.1:9/api/v1/butler/mcp"],
        ["bit-planner", "http://127.0.0.1:9/api/v1/planner/mcp"],
      ],
    );
    expect(outcome.live).toMatchObject({
      _tag: "butler",
      targetId: TARGET,
      goalId: "goal_butler",
      roundId,
      roundFence: 0,
      callerScope: `${TARGET}/butler/${roundId}`,
    });
    expect(typeof (outcome.live?.expiresAt ?? null)).toBe("number");
    // Revoked when its stage ended, while the round and its main agent still run; the
    // main agent's grant is a different one, a round's.
    expect(outcome.afterButler).toBeUndefined();
    expect(outcome.mainGrant?._tag).toBe("round");
    expect(recorder.unregistrations[0]).toEqual({
      sessionId: outcome.started.harnessSessionId ?? "",
      name: "bit-butler",
    });
    expect(recorder.ended[0]).toBe(outcome.started.harnessSessionId ?? "");
    // Its role's permissions, skills and protocol, like every stage's.
    expect(recorder.permissions).toEqual([
      sessionPermissions("butler"),
      sessionPermissions("main"),
    ]);
    expect(recorder.skills[0]).toEqual(["for-butler"]);
    expect(recorder.systemPrompts[0]).toContain(
      "You are the planner's housekeeper",
    );
    expect(recorder.systemPrompts[0]).toContain("WORKERS RUNNING NOW");
    expect(recorder.systemPrompts[0]).not.toContain(
      "create_exploration_intent",
    );
    // The rows: the butler's, running first, then done; the round began in its session.
    expect(
      outcome.during.map((stage) => [stage.stage, stage.kind, stage.status]),
    ).toEqual([
      [0, "butler", "running"],
      [1, "main", "waiting"],
    ]);
    expect(outcome.during[0]?.harnessSessionId).toBe(
      outcome.started.harnessSessionId,
    );
    expect(outcome.middle.map((stage) => stage.status)).toEqual([
      "done",
      "running",
    ]);
    expect(outcome.after.map((stage) => stage.status)).toEqual([
      "done",
      "done",
    ]);
    expect(outcome.round?.status).toBe("settled");
    // The chain is still one stage long: the butler is before it, not in it.
    expect(outcome.started.stages).toBe(1);
    // Nothing is left to stop, and the settlement counted the butler's calls.
    expect(outcome.stopped).toBe("Failure");
    await runtime.dispose();
  });

  test("the notes: its inbox lists them without the main agent's instruction to resolve every one; the main agent is briefed after it — a note it resolved is gone, the one it left is listed, and a note sent meanwhile is not", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_inbox");
        const intent = yield* onStore((store) =>
          store.addIntent(
            { callerScope: operatorScope(TARGET), targetId: TARGET },
            {
              operationId: "op-int-inbox",
              goalId: "goal_inbox",
              intentId: "int_inbox",
              question: "Does the export route trust the account header?",
              anchorObservationIds: [],
              addressesDimension: null,
            },
          ),
        );
        const housekeeping = yield* sendNote(
          "goal_inbox",
          "op-h",
          "HOUSEKEEPING: tell the worker to use account B.",
        );
        yield* sendNote(
          "goal_inbox",
          "op-d",
          "DIRECTION: test the export route next.",
        );
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const inbox = yield* onStore((store) =>
          store.stageMessage(started.roundId, 0),
        );
        // The butler resolves the housekeeping note with its own authority, and the
        // operator sends another note while it runs.
        yield* onStore((store) =>
          store.resolveNote(
            {
              callerScope: `${TARGET}/butler/${started.roundId}`,
              targetId: TARGET,
              goalId: "goal_inbox",
              roundId: started.roundId,
              roundFence: 0,
            },
            {
              operationId: "op-resolve-h",
              noteId: housekeeping.noteId,
              outcome: "adopted",
              reason: "Steered the worker onto account B.",
              intentIds: [intent.intentId],
            },
          ),
        );
        yield* sendNote("goal_inbox", "op-late", "LATE: and the admin page.");
        yield* release(started.harnessSessionId);
        const chain = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        // The butler ended done, so the round's rule is unchanged: the main agent cannot
        // conclude over the note the butler left it.
        const early = yield* onStore((store) =>
          Effect.result(
            store.recordRoundDisposition(
              roundCallerOf("goal_inbox", started.roundId),
              "waiting",
              "Nothing to add yet.",
            ),
          ),
        );
        yield* release(chain[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return {
          inbox: inbox ?? "",
          main: main ?? "",
          early: early._tag === "Failure" ? early.failure : undefined,
          taken: yield* onStore((store) => store.roundNotes(started.roundId)),
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.main).not.toContain(BUTLER_UNFINISHED_LINE);
    expect(outcome.early).toMatchObject({ reason: "notes_unresolved" });
    expect(outcome.inbox).toContain("# Butler inbox");
    expect(outcome.inbox).toContain("## Running now (0)");
    expect(outcome.inbox).toContain("No worker of this goal is running.");
    expect(outcome.inbox).toContain("## Notes from the operator (2)");
    expect(outcome.inbox).toContain(
      "HOUSEKEEPING: tell the worker to use account B.",
    );
    expect(outcome.inbox).toContain("DIRECTION: test the export route next.");
    // The "Planner notes" brief is the main agent's: it says to resolve every note.
    expect(outcome.inbox).not.toContain("Resolve every note");
    // The butler's own rule, from its opening.
    expect(outcome.inbox).toContain("NOTES FROM THE OPERATOR");
    // The main agent's briefing, built after the butler's stage ended.
    expect(outcome.main).toContain("## Notes from the operator (1)");
    expect(outcome.main).toContain("DIRECTION: test the export route next.");
    expect(outcome.main).not.toContain("HOUSEKEEPING");
    expect(outcome.main).not.toContain("LATE: and the admin page.");
    expect(outcome.main).toContain("Resolve every note");
    // The round's own set is what it took when it opened; the late note is not in it.
    expect(outcome.taken.map((note) => [note.number, note.state])).toEqual([
      [1, "adopted"],
      [2, "waiting"],
    ]);
    await runtime.dispose();
  });

  /** What a fail-safe case arranges: the stub's script, and the settle to fail if it kills. */
  type Arranged = {
    readonly kill?: Deferred.Deferred<void, HarnessTransportError>;
  };
  for (const [how, arrange, reason] of [
    [
      "its session fails",
      (held: Map<string, Script>): Arranged => {
        held.set("ses_stub_1", {
          narration: [],
          status: "failed",
          settle: Deferred.makeUnsafe<void, HarnessTransportError>(),
        });
        return {};
      },
      /^its session on .* failed/,
    ],
    [
      "its process dies mid-run and the harness can no longer be asked",
      (held: Map<string, Script>): Arranged => {
        const settle = Deferred.makeUnsafe<void, HarnessTransportError>();
        held.set("ses_stub_1", {
          narration: [],
          status: undefined,
          statusUnreachable: true,
          settle,
        });
        return { kill: settle };
      },
      /^its session on .* ended .*the process is gone/,
    ],
    [
      "the harness refuses its prompt",
      (held: Map<string, Script>): Arranged => {
        held.set("ses_stub_1", {
          narration: [],
          status: "succeeded",
          promptFails: true,
          settle: Deferred.makeUnsafe<void, HarnessTransportError>(),
        });
        return {};
      },
      /would not take its message/,
    ],
  ] as const) {
    test(`it fails safe: when ${how}, its stage is skipped with why, its credential is revoked, and the round still runs its main agent and settles`, async () => {
      const recorder = emptyRecorder();
      const { scriptFor, held, release } = scripts({
        narration: [],
        status: "succeeded",
      });
      const arranged = arrange(held);
      const activity = makeWorkerActivity();
      const { root, workspace, runtime, ready, registry } = world(
        scriptFor,
        recorder,
        { activity, askTimeout: "10 millis" },
      );
      await ready;
      const credentials = await registry;
      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* goal(root, workspace, "goal_failsafe");
          yield* seedRunningWorker(activity, "goal_failsafe");
          const planner = yield* PlanSupervisor;
          const started = yield* planner.start(input);
          if (arranged.kill !== undefined)
            yield* Deferred.fail(
              arranged.kill,
              transport("session.wait", "the process is gone"),
            );
          else yield* release("ses_stub_1");
          const chain = yield* waitFor(
            onStore((store) => chainStagesOf(store, started.roundId)),
            (rows) => rows[0]?.harnessSessionId != null,
          );
          const butlerBearer = (
            recorder.registrations[0]?.bearer ?? ""
          ).replace("Bearer ", "");
          const butlerGrant = yield* credentials.resolve(butlerBearer);
          const main = yield* onStore((store) =>
            store.stageMessage(started.roundId, 1),
          );
          yield* release(chain[0]?.harnessSessionId ?? null);
          yield* awaitSettled(started.roundId);
          return {
            butlerGrant,
            main: main ?? "",
            stages: yield* allStages(started.roundId),
            round: yield* onStore((store) => store.loadRound(started.roundId)),
            // The next round's butler finds the same worker: nothing was lost.
            next: yield* Effect.gen(function* () {
              const again = yield* planner.start(input);
              const inbox = yield* onStore((store) =>
                store.stageMessage(again.roundId, 0),
              );
              yield* planner.stop(again.roundId);
              return inbox ?? "";
            }),
          };
        }).pipe(Effect.orDie),
      );
      expect(outcome.stages.map((stage) => [stage.kind, stage.status])).toEqual(
        [
          ["butler", "skipped"],
          ["main", "done"],
        ],
      );
      expect(outcome.stages[0]?.failure ?? "").toMatch(reason);
      expect(outcome.stages[0]?.failure).not.toBe(STAGE_NOT_NEEDED);
      expect(outcome.butlerGrant).toBeUndefined();
      expect(outcome.round?.status).toBe("settled");
      // The main agent was still briefed, with the worker in one line.
      expect(outcome.main).toContain("## Running now (1)");
      expect(outcome.main).toContain("- int_running · att_running · running");
      expect(outcome.next).toContain("attempt_id: att_running");
      await runtime.dispose();
    });
  }

  test("every stage reads what agents may do with a reached service as it starts, not as the round did (round contexts4)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder);
    await ready;
    const option = (set: "full_access" | "excluded") =>
      onStore((store) =>
        store.setServicePermission(TARGET, {
          contextId: null,
          option: set,
          by: { by: "operator" },
        }),
      );
    const read = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_options");
        yield* withOneChallenger("goal_options");
        yield* option("full_access");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const [first] = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const challenger = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* option("excluded");
        yield* release(first?.harnessSessionId ?? null);
        const stages = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[1]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 2),
        );
        yield* release(stages[1]?.harnessSessionId ?? null);
        yield* planner.stop(started.roundId).pipe(Effect.ignore);
        return { challenger: challenger ?? "", main: main ?? "" };
      }).pipe(Effect.orDie),
    );
    expect(read.challenger).toContain(
      "What you reach through an in-scope host counts as in scope",
    );
    expect(read.challenger).not.toContain("- excluded, for all of it");
    expect(read.main).toContain("- excluded, for all of it");
    expect(read.main).not.toContain(
      "What you reach through an in-scope host counts as in scope",
    );
  });

  test("a butler that did not finish loses nothing (fix round 1): the main agent is told so in one line and a challenger is not, the round concludes over the housekeeping note it left, and the next round's butler is handed that note", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    held.set("ses_stub_1", {
      narration: [],
      status: "failed",
      settle: Deferred.makeUnsafe<void, HarnessTransportError>(),
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const NOTE = "Stop the worker that maps the lab users one by one.";
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_left");
        yield* withOneChallenger("goal_left");
        const note = yield* sendNote("goal_left", "op-stop", NOTE);
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* release("ses_stub_1");
        const challengerStage = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const challenger = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* release(challengerStage[0]?.harnessSessionId ?? null);
        const mainStage = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[1]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 2),
        );
        // What a model did, told in words to leave the note: it declines it. The store
        // refuses, so the note is not ended (ST3b-2, O1).
        const declined = yield* onStore((store) =>
          Effect.result(
            store.resolveNote(roundCallerOf("goal_left", started.roundId), {
              operationId: "op-decline",
              noteId: note.noteId,
              outcome: "declined",
              reason: "The next butler will stop it.",
              intentIds: [],
            }),
          ),
        );
        // The main agent concludes without resolving the note: it could not carry it out.
        const recorded = yield* onStore((store) =>
          Effect.result(
            store.recordRoundDisposition(
              roundCallerOf("goal_left", started.roundId),
              "waiting",
              "The butler did not finish; the stop order is left for the next one.",
            ),
          ),
        );
        yield* release(mainStage[1]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        const again = yield* planner.start(input);
        const inbox = yield* onStore((store) =>
          store.stageMessage(again.roundId, 0),
        );
        const taken = yield* onStore((store) =>
          store.roundNotes(again.roundId),
        );
        yield* planner.stop(again.roundId);
        return {
          noteId: note.noteId,
          challenger: challenger ?? "",
          main: main ?? "",
          declined:
            declined._tag === "Failure" && "reason" in declined.failure
              ? declined.failure.reason
              : declined._tag,
          recorded: recorded._tag,
          stages: yield* allStages(started.roundId),
          round: yield* onStore((store) => store.loadRound(started.roundId)),
          first: yield* onStore((store) => store.roundNotes(started.roundId)),
          inbox: inbox ?? "",
          taken,
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.stages.map((stage) => [stage.kind, stage.status])).toEqual([
      ["butler", "skipped"],
      ["challenger", "done"],
      ["main", "done"],
    ]);
    // Told once, as the first line of why the round started; the note is still listed.
    expect(outcome.main).toContain(
      `## Why this round started and what changed\n\n${BUTLER_UNFINISHED_LINE}\n\nWHY THIS ROUND STARTED`,
    );
    expect(outcome.main.split(BUTLER_UNFINISHED_LINE)).toHaveLength(2);
    expect(outcome.main).toContain("## Notes from the operator (1)");
    expect(outcome.main).toContain(NOTE);
    // The notes section says they wait, in place of the brief that asks for each to be
    // resolved (ST3b-2, O1) — and the store holds it: the decline was refused.
    expect(outcome.main).toContain(
      "This round's butler did not finish, so NO note is resolved in this round",
    );
    expect(outcome.main).toContain(
      "Do not call resolve_planner_note in this round: it is refused.",
    );
    expect(outcome.main).not.toContain(
      "Resolve every note with resolve_planner_note",
    );
    expect(outcome.declined).toBe("butler_unfinished");
    // A challenger resolves no note and records no disposition: it is not told in the
    // opening. Its notes section is the main agent's: the notes wait.
    expect(outcome.challenger).toContain(NOTE);
    expect(outcome.challenger).not.toContain(BUTLER_UNFINISHED_LINE);
    expect(outcome.challenger).not.toContain(
      "Resolve every note with resolve_planner_note",
    );
    // The round concluded with its note unresolved.
    expect(outcome.recorded).toBe("Success");
    expect(outcome.round?.disposition).toBe("waiting");
    expect(outcome.round?.status).toBe("settled");
    expect(outcome.first.map((note) => [note.noteId, note.state])).toEqual([
      [outcome.noteId, "waiting"],
    ]);
    // And the next round's butler has it: in its inbox and in its round's set.
    expect(outcome.inbox).toContain("## Notes from the operator (1)");
    expect(outcome.inbox).toContain(NOTE);
    expect(outcome.taken.map((note) => [note.noteId, note.state])).toEqual([
      [outcome.noteId, "waiting"],
    ]);
    await runtime.dispose();
  });

  test("the main agent's opening counts the workers as the butler left them (fix round 1): one it stopped is not in the count, which is the one Running now lists", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_count");
        yield* seedRunningWorker(activity, "goal_count", "kept");
        yield* seedRunningWorker(activity, "goal_count", "stray");
        // Each attempt holds its intent's claim, as a dispatched one does: the claims
        // are what the opening counts.
        for (const suffix of ["kept", "stray"])
          yield* onStore((store) =>
            store.claimIntent(
              { callerScope: operatorScope(TARGET), targetId: TARGET },
              `int_${suffix}`,
              `att_${suffix}`,
            ),
          );
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start({
          ...input,
          trigger: { startedBy: "heartbeat" },
        });
        const inbox = yield* onStore((store) =>
          store.stageMessage(started.roundId, 0),
        );
        // What the butler's stop comes to in the record: the attempt ended and its
        // claim was released.
        yield* onStore((store) =>
          store.settleAttempt("att_stray", "interrupted"),
        );
        yield* activity.end("att_stray");
        yield* release(started.harnessSessionId);
        const chain = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* release(chain[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return { inbox: inbox ?? "", main: main ?? "" };
      }).pipe(Effect.orDie),
    );
    expect(outcome.inbox).toContain("## Running now (2)");
    // Not the 2 the round opened on.
    expect(outcome.main).toContain(
      "WHY THIS ROUND STARTED: the goal's heartbeat came due, and 1 worker\nattempt(s) of this goal are in flight.",
    );
    expect(outcome.main).toContain("## Running now (1)");
    expect(outcome.main).toContain("- int_kept · att_kept · running");
    expect(outcome.main).not.toContain("att_stray · running");
    // The butler ended done: nothing about it is said.
    expect(outcome.main).not.toContain(BUTLER_UNFINISHED_LINE);
    await runtime.dispose();
  });

  test("a supervision round whose only worker the butler stopped: the main agent's opening is chosen again and is the waiting one, not supervision (ST3b-1 review 2, N1)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_only");
        yield* seedRunningWorker(activity, "goal_only", "stray");
        yield* onStore((store) =>
          store.claimIntent(
            { callerScope: operatorScope(TARGET), targetId: TARGET },
            "int_stray",
            "att_stray",
          ),
        );
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start({
          ...input,
          trigger: { startedBy: "heartbeat" },
        });
        const inbox = yield* onStore((store) =>
          store.stageMessage(started.roundId, 0),
        );
        // What the butler's stop comes to in the record: the attempt ended and its
        // claim was released. Its intent is open again, and waits to start.
        yield* onStore((store) =>
          store.settleAttempt("att_stray", "interrupted"),
        );
        yield* activity.end("att_stray");
        yield* release(started.harnessSessionId);
        const chain = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* release(chain[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return { inbox: inbox ?? "", main: main ?? "" };
      }).pipe(Effect.orDie),
    );
    // The round opened to supervise one worker, and its butler was handed it.
    expect(outcome.inbox).toContain("## Running now (1)");
    // Nothing runs when the main agent is briefed: the opening says what is true then.
    expect(outcome.main).toContain(
      "WHY THIS ROUND STARTED: the goal's heartbeat came due.\n\nNothing of this goal is running, but 1 open intent(s) wait to start:",
    );
    expect(outcome.main).not.toContain("attempt(s) of this goal are in flight");
    expect(outcome.main).not.toContain("Review Running now first");
    expect(outcome.main).not.toContain("att_stray · running");
    await runtime.dispose();
  });

  test("Stop round while it runs interrupts its session and settles the round interrupted; the chain never starts", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: "succeeded" });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_butler_stop");
        yield* seedRunningWorker(activity, "goal_butler_stop");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const stopped = yield* planner.stop(started.roundId);
        return {
          started,
          stopped,
          stages: yield* allStages(started.roundId),
        };
      }).pipe(Effect.orDie),
    );
    expect(recorder.interrupts).toEqual([
      outcome.started.harnessSessionId ?? "",
    ]);
    expect(outcome.stopped.status).toBe("interrupted");
    expect(outcome.stages.map((stage) => [stage.kind, stage.status])).toEqual([
      ["butler", "interrupted"],
      ["main", "not_run"],
    ]);
    expect(recorder.prompts).toEqual([taskReadyMessage("planner-butler")]);
    await runtime.dispose();
  });

  test("Stop butler ends its stage only (ST3c, B): its session is interrupted, its row reads stopped and counts as not finished, and the round carries on to its main agent, told the butler did not finish", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_stop_butler");
        yield* seedRunningWorker(activity, "goal_stop_butler");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.stopButler(started.roundId);
        // Answered once its stage has ended: the row is recorded already.
        const butler = (yield* allStages(started.roundId))[0];
        const mainStage = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        // A second stop finds no butler running: refused, and nothing changes.
        const again = yield* Effect.result(planner.stopButler(started.roundId));
        yield* release(mainStage[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return {
          started,
          butler,
          main: main ?? "",
          again: again._tag === "Failure" ? again.failure.reason : again._tag,
          stages: yield* allStages(started.roundId),
          round: yield* onStore((store) => store.loadRound(started.roundId)),
        };
      }).pipe(Effect.orDie),
    );
    expect(recorder.interrupts).toEqual([
      outcome.started.harnessSessionId ?? "",
    ]);
    expect(outcome.butler).toMatchObject({
      kind: "butler",
      status: "interrupted",
      failure: STAGE_BUTLER_STOPPED,
    });
    expect(butlerDidNotFinish(outcome.stages)).toBe(true);
    expect(outcome.main).toContain(BUTLER_UNFINISHED_LINE);
    expect(outcome.again).toBe("butler_not_running");
    expect(outcome.stages.map((stage) => [stage.kind, stage.status])).toEqual([
      ["butler", "interrupted"],
      ["main", "done"],
    ]);
    // The round itself was not stopped: it ran on to its end.
    expect(outcome.round?.status).not.toBe("interrupted");
    await runtime.dispose();
  });

  /**
   * ST3c fix 1, RV-B1: Stop butler from the moment the stage starts. Parked at each harness
   * call before the butler's turn — its session opening, its tools being registered — the
   * stop ends the stage as it does mid-turn: the row reads stopped and counts as not
   * finished while the main agent runs, the main agent is told, a session that opened is
   * ended and the credential it was handed no longer resolves.
   */
  for (const at of ["opening", "registering"] as const) {
    test(`Stop butler while the butler's session is ${at} ends the stage as it does mid-turn (ST3c fix 1, RV-B1)`, async () => {
      const recorder = emptyRecorder();
      const { scriptFor, release } = scripts({
        narration: [],
        status: "succeeded",
      });
      const activity = makeWorkerActivity();
      const entered = Effect.runSync(Deferred.make<void>());
      const gate = Effect.runSync(Deferred.make<void>());
      const park = { at: 1, entered, gate };
      const { root, workspace, runtime, ready, registry } = world(
        scriptFor,
        recorder,
        {
          activity,
          askTimeout: "10 millis",
          faults:
            at === "opening" ? { parkCreate: park } : { parkRegister: park },
        },
      );
      await ready;
      const goalId = `goal_stop_${at}`;
      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const input = yield* goal(root, workspace, goalId);
          yield* seedRunningWorker(activity, goalId);
          const planner = yield* PlanSupervisor;
          const starting = yield* Effect.forkChild(planner.start(input));
          yield* Deferred.await(entered);
          const roundId = (yield* planner.running)[0]?.roundId ?? "";
          const butlerSession =
            (yield* allStages(roundId))[0]?.harnessSessionId ?? "";
          yield* planner.stopButler(roundId);
          // Answered once the stage has ended: the row is recorded already.
          const afterStop = (yield* allStages(roundId))[0];
          const mainStage = yield* waitFor(
            onStore((store) => chainStagesOf(store, roundId)),
            (rows) => rows[0]?.harnessSessionId != null,
          );
          const main = yield* onStore((store) =>
            store.stageMessage(roundId, 1),
          );
          const whileMainRan = yield* allStages(roundId);
          yield* release(mainStage[0]?.harnessSessionId ?? null);
          yield* Fiber.join(starting).pipe(Effect.ignore);
          yield* awaitSettled(roundId);
          return {
            butlerSession,
            afterStop,
            main: main ?? "",
            whileMainRan,
            final: yield* allStages(roundId),
          };
        }).pipe(Effect.orDie),
      );
      expect(outcome.afterStop).toMatchObject({
        kind: "butler",
        status: "interrupted",
        failure: STAGE_BUTLER_STOPPED,
      });
      expect(
        outcome.whileMainRan.map((stage) => [stage.kind, stage.status]),
      ).toEqual([
        ["butler", "interrupted"],
        ["main", "running"],
      ]);
      expect(butlerDidNotFinish(outcome.whileMainRan)).toBe(true);
      expect(outcome.main).toContain(BUTLER_UNFINISHED_LINE);
      expect(
        outcome.final.map((stage) => [stage.kind, stage.status, stage.failure]),
      ).toEqual([
        ["butler", "interrupted", STAGE_BUTLER_STOPPED],
        ["main", "done", null],
      ]);
      // The butler's session was never prompted.
      expect(recorder.prompts).toEqual([taskReadyMessage("planner-round")]);
      if (at === "registering") {
        // It had opened: it is ended, and the bearer it was being handed is revoked.
        expect(recorder.ended).toContain(outcome.butlerSession);
        const bearer = (recorder.registrations[0]?.bearer ?? "").replace(
          "Bearer ",
          "",
        );
        expect(bearer).not.toBe("");
        const credentials = await registry;
        expect(
          await runtime.runPromise(credentials.resolve(bearer)),
        ).toBeUndefined();
      }
      await runtime.dispose();
    });
  }

  test("Stop butler racing the butler's own end is harmless (ST3c, B): the end recorded first stands, once, the stop says the butler had already ended (fix 1, RV-N2), and the round goes on as one whose butler finished", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_butler_race");
        yield* seedRunningWorker(activity, "goal_butler_race");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        // The butler's own end is recorded, and the stop lands before its fiber is gone:
        // the stop's record is not written over it.
        yield* onStore((store) =>
          store.finishStage(started.roundId, 0, "done", null),
        );
        const stopped = yield* Effect.result(
          planner.stopButler(started.roundId),
        );
        const mainStage = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        const main = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        yield* release(mainStage[0]?.harnessSessionId ?? null);
        yield* awaitSettled(started.roundId);
        return {
          stopped:
            stopped._tag === "Failure"
              ? [stopped.failure.reason, stopped.failure.detail]
              : stopped._tag,
          main: main ?? "",
          stages: yield* allStages(started.roundId),
        };
      }).pipe(Effect.orDie),
    );
    expect(outcome.stages[0]).toMatchObject({
      kind: "butler",
      status: "done",
      failure: null,
    });
    expect(butlerDidNotFinish(outcome.stages)).toBe(false);
    expect(outcome.main).not.toContain(BUTLER_UNFINISHED_LINE);
    // Nothing was stopped, and the answer says so rather than a plain OK.
    expect(outcome.stopped).toEqual([
      "butler_already_ended",
      "The butler had already ended on its own; nothing was stopped.",
    ]);
    await runtime.dispose();
  });

  test("a challenger is not handed the butler as an earlier stage: its message names no stage before it, and its Running now is the same one line", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release, releaseAll } = scripts({
      narration: [],
      status: "succeeded",
    });
    const activity = makeWorkerActivity();
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      activity,
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_ch");
        yield* withOneChallenger("goal_ch");
        yield* seedRunningWorker(activity, "goal_ch");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* release(started.harnessSessionId);
        const chain = yield* waitFor(
          onStore((store) => chainStagesOf(store, started.roundId)),
          (rows) => rows[0]?.harnessSessionId != null,
        );
        // And until that stage is prompted (surface tree ST3b-2): its row names its session
        // a moment before the session opens, and what follows reads the recorder.
        yield* waitFor(
          Effect.sync(() => recorder.prompts.length),
          (prompts) => prompts >= 2,
        );
        const challenger = yield* onStore((store) =>
          store.stageMessage(started.roundId, 1),
        );
        return {
          challenger: challenger ?? "",
          given: [chain[0]?.givenDrafts, chain[0]?.givenSuggestions],
        };
      }).pipe(Effect.orDie),
    );
    expect(recorder.prompts).toEqual([
      taskReadyMessage("planner-butler"),
      taskReadyMessage("planner-challenger"),
    ]);
    expect(outcome.challenger).toContain("## Running now (1)");
    expect(outcome.challenger).toContain(
      "- int_running · att_running · running",
    );
    expect(outcome.challenger).not.toContain("http_request: GET /login");
    expect(outcome.challenger).not.toContain("butler");
    expect(outcome.challenger).not.toContain("Stage 0");
    expect(outcome.given).toEqual([0, 0]);
    await runtime.runPromise(releaseAll());
    await runtime.dispose();
  });
});

/* ── The wind-down of a round in flight (slice 6d, bug-forge B) ──────────────── */

describe("a round in flight winds down with its goal", () => {
  test("a running challenger gets the request as a preemptive steer; once it answers no later stage starts, its drafts are kept, and the round settles interrupted", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "200 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_wind");
        yield* withOneChallenger("goal_wind");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        const asked = yield* planner.windDown({
          roundId: started.roundId,
          why: "paused",
          minutes: 5,
        });
        // Asked once: a second ask keeps the first clock and sends nothing more.
        const again = yield* planner.windDown({
          roundId: started.roundId,
          why: "ended",
          minutes: 5,
        });
        const steersAfterAsk = recorder.steers.length;
        yield* release(started.harnessSessionId);
        yield* awaitSettled(started.roundId);
        const read = yield* onStore((store) =>
          Effect.all({
            stages: chainStagesOf(store, started.roundId),
            round: store.loadRound(started.roundId),
            wind: store.roundWindDown(started.roundId),
          }),
        );
        return { started, asked, again, steersAfterAsk, ...read };
      }).pipe(Effect.orDie),
    );
    expect(outcome.asked).toBeNumber();
    expect(outcome.again).toBe(outcome.asked);
    expect(outcome.steersAfterAsk).toBe(1);
    const steer = recorder.steers[0];
    expect(steer?.sessionId).toBe(outcome.started.harnessSessionId ?? "");
    expect(steer?.urgency).toBe("preemptive");
    expect(steer?.text).toContain('kind="wind-down-request"');
    expect(steer?.text).toContain("Draft nothing new");
    expect(outcome.wind.why).toBe("paused");
    expect(outcome.wind.message).toBe(steer?.text ?? null);
    expect(outcome.round?.status).toBe("interrupted");
    expect(outcome.stages.map((stage) => stage.status)).toEqual([
      "done",
      "skipped",
    ]);
    expect(outcome.stages[1]?.failure).toContain(
      "its goal was paused before this stage started",
    );
    // The main agent never had a session.
    expect(recorder.ended).toEqual([outcome.started.harnessSessionId ?? ""]);
    await runtime.dispose();
  });

  test("a running main agent is asked the same way, and a round that settles during it counts as it would have", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      status: "succeeded",
    });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "200 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_main_wind");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.windDown({
          roundId: started.roundId,
          why: "ended",
          minutes: 5,
        });
        yield* release(started.harnessSessionId);
        yield* awaitSettled(started.roundId);
        return {
          started,
          round: yield* onStore((store) => store.loadRound(started.roundId)),
        };
      }).pipe(Effect.orDie),
    );
    expect(recorder.steers[0]?.text).toContain("The operator ended this goal");
    expect(recorder.steers[0]?.text).toContain("this round's disposition");
    // Its main stage ran to its end: the round settles as it would have.
    expect(outcome.round?.status).toBe("settled");
    await runtime.dispose();
  });

  test("a stage that outlasts its window is force-stopped and reads so", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({ narration: [], status: undefined });
    const { root, workspace, runtime, ready } = world(scriptFor, recorder, {
      askTimeout: "10 millis",
    });
    await ready;
    const outcome = await runtime.runPromise(
      Effect.gen(function* () {
        const input = yield* goal(root, workspace, "goal_force");
        const planner = yield* PlanSupervisor;
        const started = yield* planner.start(input);
        yield* planner.windDown({
          roundId: started.roundId,
          why: "paused",
          minutes: 5,
        });
        yield* planner.forceStop(started.roundId);
        return yield* onStore((store) =>
          Effect.all({
            stages: chainStagesOf(store, started.roundId),
            round: store.loadRound(started.roundId),
            wind: store.roundWindDown(started.roundId),
          }),
        );
      }).pipe(Effect.orDie),
    );
    expect(outcome.round?.status).toBe("interrupted");
    expect(outcome.stages[0]?.status).toBe("interrupted");
    expect(outcome.stages[0]?.failure).toBe(STAGE_FORCE_STOPPED);
    expect(outcome.wind.forceStoppedAt).not.toBeNull();
    await runtime.dispose();
  });
});
