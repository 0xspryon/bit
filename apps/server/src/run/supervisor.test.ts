/**
 * Real-SQLite tests for the detached run.
 *
 * Every claim here is a *behaviour* rather than a type, and each one was a property the
 * single-effect `runWorkerPhase` could not have:
 *
 * 1. **A start returns before the run finishes.** Asserted against a session that is still
 *    going when the start call has already answered, not against a timing measurement.
 * 2. **Two runs against two targets write to their own files, at once.** The reason this is
 *    the interesting concurrency case and not two runs against one target: it is what the
 *    pinned MCP store made impossible, so it is the thing dispatch-by-credential buys.
 * 3. **A stop settles and revokes.** Both, read back from the attempt row and the
 *    credential registry rather than taken from the response.
 * 4. **A supervisor whose stream dies reconciles rather than infers.** Three versions of
 *    it, because "nothing to infer from" has three shapes: the narration stream fails, the
 *    long poll fails, and both fail with the harness unable to say anything either.
 * 5. **Lifecycle events land in sequence order.** `attempt.started` then
 *    `attempt.settled`, in one target's own log, with the three caller-authority columns
 *    null on both.
 *
 * ## The harness is a fake, and the fake is the point
 *
 * The supervisor's job is everything *around* the agent: what is forked where, what the
 * attempt row says afterwards, which credential still resolves, what reaches the
 * narration bus. A real harness would make each of those assertions wait on a model
 * and a provider login, and — worse — would make "the stream died" and "the harness cannot
 * answer" states a test could not produce on demand. So the client is a fake whose every
 * answer a test chooses, and the real harness is exercised separately against a live
 * server.
 *
 * What is **not** faked: the fleet, the two target databases, the credential registry, the
 * narration bus and the supervisor itself. The attempt rows these tests read are rows in
 * files on disk, which is why this suite is part of `test:persistence`.
 */
import { sessionPermissions } from "@bit/prompts";
import type { SessionPermissions } from "@bit/prompts";
import { SessionTasks } from "../agent/sessionTasks";
import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { seedTestAgents, testWorker } from "../agent/testAgents";
import type { ModelOptionSelection } from "@bit/contracts";
import { afterEach, describe, expect, test } from "bun:test";
import {
  WORKER_BRIEF,
  ROLE_TOOLS,
  TASK_POINTER,
  TASK_PROTOCOL,
  WORKER_DATA_RULE,
  untagged,
  taskReadyMessage,
  workerBriefText,
} from "@bit/prompts";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  Stream,
  type Duration,
} from "effect";

import { reportingProbe } from "../errors/fixtures/reportingProbe";
import {
  AgentHarness,
  type HarnessNarration,
  type NarrationDetail,
  type TerminalOutcome,
} from "../harness/agentHarness";
import { newClaudeCodeSessionId } from "../harness/claudeCodeClient";
import { newPiSessionId } from "../harness/piClient";
import { HarnessTransportError } from "../harness/errors";
import {
  DriverKind,
  defaultInstanceIdForDriver,
  type HarnessInstance,
} from "../harness/identity";
import { HarnessResolver } from "../harness/resolver";
import { stubHarness, STUB_INSTANCE } from "../harness/stubHarness";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { operatorScope, type ObservationStore } from "../persistence/store";
import * as identifier from "../persistence/identifier";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { BitSkills } from "../skills/skillStore";
import { RunNarrations, type RunNarration } from "./narration";
import {
  settlementFor,
  roundSettlementFor,
  type SupervisionEnd,
} from "./settlement";
import {
  WorkerEndpoints,
  RunSupervisor,
  chooseHarness,
  type RunInput,
} from "./supervisor";
import { openStartedGoal } from "../persistence/fixtures";
import { bodiesBlock, idsOut } from "../fixture/factBodies";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newRoot = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "bit-supervisor-"));
  directories.push(directory);
  return join(directory, "fleet");
};

/* ── The fake harness ────────────────────────────────────────────────────────── */

/**
 * What one scripted session does, and what a test can watch it do.
 *
 * `settle` is a `Deferred` the test completes to let `waitForIdle` return, which is how a
 * test holds a run open for as long as it needs to assert that the start call has already
 * come back. `narrate` is a queue the test pushes entries onto. Neither has a timer in
 * it: a test that slept would be asserting about a schedule rather than about the
 * supervisor.
 */
interface Script {
  /** Resolved by the test to let the long poll return. Fail it to break the poll. */
  readonly settle: Deferred.Deferred<void, HarnessTransportError>;
  /** Entries the narration stream emits, then it stays open until interrupted. */
  readonly narration: readonly HarnessNarration[];
  /** How the narration stream ends: `open` stays up, `fail` breaks it. */
  readonly stream: "open" | "fail";
  /** What `session.get` answers. `undefined` is "no outcome on the session". */
  readonly status: TerminalOutcome | undefined;
  /** When true, `session.get` fails: the harness cannot be asked at all. */
  readonly statusUnreachable?: boolean;
  /**
   * When true, `session.get` never answers.
   *
   * Different from `statusUnreachable` in the way that matters to a bound: a failure
   * returns, a silence does not, and only the second can hang a shutdown.
   */
  readonly statusHangs?: boolean;
  /**
   * When true, `prompt` **dies** rather than failing.
   *
   * A defect, not a typed failure, and the distinction is the whole point of the test that
   * uses it: `Effect.result` absorbs the second and not the first, so a defect propagates
   * out of the supervised body with `ending` still holding its `stopped` default. The
   * prompt is where it is injected because it is the first seam *after* the attempt's
   * finalizer is registered — which is the only region where the inversion is reachable.
   */
  readonly promptDefect?: boolean;
}

interface Recorder {
  readonly prompts: string[];
  readonly registrations: { name: string; url: string; bearer: string }[];
  /** Registrations taken back, so "the entry went with the credential" is checkable. */
  readonly unregistrations: { sessionId: string; name: string }[];
  readonly interrupts: string[];
  readonly created: string[];
  /** What each `createSession` was handed of the model, after the supervisor resolved it. */
  readonly sessionOptions: (readonly ModelOptionSelection[] | undefined)[];
  /** The `permissions` each `createSession` was handed (slice 6b). */
  readonly sessionPermissions: (SessionPermissions | undefined)[];
  /** The `systemPrompt` each `createSession` was handed (goal port slice F). */
  readonly systemPrompts: (string | undefined)[];
  /** The directory each `createSession` was handed: its cwd (goal port W1). */
  readonly directories: (string | undefined)[];
  /** The names of the skills each `createSession` was handed (thin briefing 9). */
  readonly skills: (readonly string[] | undefined)[];
}

const transport = (operation: string, detail: string) =>
  new HarnessTransportError({
    operation,
    status: undefined,
    tag: "TestError",
    detail,
    cause: detail,
  });

const narration = (
  type: string,
  sequence: number,
  outcome?: TerminalOutcome,
  /**
   * What the entry is, as this application reads it.
   *
   * `opaque` by default, because nothing in this suite is about rendering: the supervisor
   * forwards whatever the harness says to the narration bus without reading `detail`, and
   * a test that had to name a detail per entry would be stating a dependency the
   * supervisor does not have. The suite that *is* about rendering is
   * `run/liveTranscript.test.ts`.
   */
  detail: NarrationDetail = { _tag: "opaque" },
): HarnessNarration => ({
  type,
  sequence,
  at: 1_700_000_000_000 + sequence,
  outcome,
  detail,
});

/**
 * A client that answers from a script, keyed by session id.
 *
 * `scriptFor` is a function rather than a map so a test can hand one script to every
 * session without naming the ids the supervisor is about to mint — the supervisor mints
 * them, which is the behaviour under test in §5 of the brief, so a test cannot know them
 * in advance.
 */
const fakeClient = (
  scriptFor: (sessionId: string) => Script,
  recorder: Recorder,
  options?: {
    /** Mints ids in a given harness's format, so a test can see which one ran. */
    readonly newSessionId?: () => string;
  },
): Layer.Layer<AgentHarness> =>
  Layer.succeed(
    AgentHarness,
    stubHarness({
      ...(options?.newSessionId === undefined
        ? {}
        : { newSessionId: options.newSessionId }),
      registerMcpServer: (_sessionId, name, config) =>
        Effect.sync(() => {
          recorder.registrations.push({
            name,
            url: config.url,
            bearer: Redacted.value(
              config.headers["authorization"] ?? Redacted.make(""),
            ),
          });
        }),
      unregisterMcpServer: (sessionId, name) =>
        Effect.sync(() => {
          recorder.unregistrations.push({ sessionId, name });
        }),
      createSession: (input) =>
        Effect.sync(() => {
          // Honours the id it is handed, like both real harnesses were verified to do. A
          // test for the case where it does *not* is below, and overrides this.
          const id = input.sessionId ?? "ses_chosen_by_harness";
          recorder.created.push(id);
          recorder.sessionOptions.push(input.options);
          recorder.sessionPermissions.push(input.permissions);
          recorder.systemPrompts.push(input.systemPrompt);
          recorder.directories.push(input.directory);
          recorder.skills.push(input.skills?.map((skill) => skill.name));
          return { id };
        }),
      prompt: (sessionId, text) =>
        Effect.suspend(() => {
          if (scriptFor(sessionId).promptDefect === true) {
            // `die`, not `fail`: the shape of a bug in a seam — a thrown `TypeError`, a
            // broken invariant — rather than an outcome the supervisor declared it could
            // receive.
            return Effect.die(new Error("scripted: the prompt seam has a bug"));
          }
          recorder.prompts.push(`${sessionId}:${text}`);
          return Effect.succeed({ delivered: true });
        }),
      waitForIdle: (sessionId) => Deferred.await(scriptFor(sessionId).settle),
      sessionStatus: (sessionId) => {
        const script = scriptFor(sessionId);
        if (script.statusHangs === true) return Effect.never;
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
      messages: () => Effect.succeed([]),
      interruptSession: (sessionId) =>
        Effect.andThen(
          Effect.sync(() => {
            recorder.interrupts.push(sessionId);
          }),
          // A harness that will not answer `session.get` will not answer this either, so
          // the script's silence covers both asks the finalizer makes.
          scriptFor(sessionId).statusHangs === true
            ? Effect.never
            : Effect.succeed(true),
        ),
      sessionEvents: (sessionId) => {
        const script = scriptFor(sessionId);
        const emitted = Stream.fromIterable(script.narration);
        return script.stream === "fail"
          ? Stream.concat(
              emitted,
              Stream.fail(transport("event.subscribe", "the socket dropped")),
            )
          : // Stays open after the scripted entries, like a real subscription does: it
            // ends when the consuming fiber is interrupted and not before.
            Stream.concat(emitted, Stream.never);
      },
    }),
  );

/* ── The world under test ────────────────────────────────────────────────────── */

const emptyRecorder = (): Recorder => ({
  prompts: [],
  registrations: [],
  unregistrations: [],
  interrupts: [],
  created: [],
  sessionOptions: [],
  sessionPermissions: [],
  skills: [],
  systemPrompts: [],
  directories: [],
});

/** What a worker reads through bit_read_task: its task's briefing (goal port slice F). */
const briefingOf = (attemptId: string) =>
  Effect.flatMap(SessionTasks, (tasks) =>
    Effect.map(tasks.read(`attempt:${attemptId}`), (read) =>
      String(read.task["briefing"] ?? ""),
    ),
  );

/**
 * A fleet with the given targets registered and swept, and a supervisor over it.
 *
 * `TargetStores.layer` and a real `FleetStore`, not `ofStore`: the point of two targets is
 * that the resolver has to pick between two files, and a resolver holding one entry could
 * not be wrong in the way this is checking it is not.
 */
const world = (
  targets: readonly string[],
  scriptFor: (sessionId: string) => Script,
  recorder: Recorder,
  options?: {
    readonly askTimeout?: Duration.Input | undefined;
    /** Endpoints that are not published yet, to hold a start where `main.ts` holds one. */
    readonly endpoints?: Layer.Layer<WorkerEndpoints> | undefined;
    /** bit's skills, given to the supervisor's layer only, as the composition root does. */
    readonly skills?: BitSkills["Service"] | undefined;
  },
) => {
  const root = newRoot();
  const fleet = FleetStore.layer(fleetRootsAt(root));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const supervisor =
    options?.askTimeout === undefined
      ? RunSupervisor.layer
      : RunSupervisor.layerWith({ askTimeout: options.askTimeout });
  const layer = Layer.mergeAll(
    fleet,
    stores,
    McpCredentials.layer,
    RunNarrations.layer,
    // The task registry (goal port slice F): what a worker reads through bit_read_task.
    SessionTasks.layer,
    supervisor.pipe(
      Layer.provide(SessionTasks.layer),
      // One instance in most of this file: the resolver in front of the seam is a wrapper
      // here rather than a choice, which is the point — nothing in the supervisor changed
      // shape when the choice arrived. The two-instance cases are in their own block.
      Layer.provide(HarnessResolver.single),
      Layer.provide(fakeClient(scriptFor, recorder)),
      Layer.provide(stores),
      Layer.provide(McpCredentials.layer),
      Layer.provide(RunNarrations.layer),
      Layer.provide(
        options?.skills === undefined
          ? Layer.empty
          : Layer.succeed(BitSkills, options.skills),
      ),
      Layer.provide(
        options?.endpoints ??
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
      for (const targetId of targets) {
        yield* registry.register({
          targetId,
          name: targetId,
          scopeNote: "the local fixture only",
        });
      }
      yield* registry.migrateFleet();
      yield* seedEveryTargetsTestAgents;
    }).pipe(Effect.orDie),
  );
  /**
   * The credential registry as a value, so a test can read it after `dispose()`.
   *
   * The service is a closure over a plain `Map`, so `size` runs with no context and keeps
   * answering once the layer's scope is gone — which is the only way to assert that a
   * shutdown revoked what it was supposed to.
   */
  const registry = runtime.runPromise(Effect.map(McpCredentials, (it) => it));
  return { root, runtime, ready, registry };
};

/**
 * How many events making a run's goal and intent writes: `goal.added`, the operator's
 * Start (`goal.resumed`: a goal is created paused, bug-forge 5), then `intent.added`.
 *
 * Named so that an assertion about an attempt's position in the log reads as "after the
 * fixture" rather than as a bare number that happens to be 4.
 */
const FIXTURE_EVENTS = 3;

/** A target's `attempt.*` events: the run's own, without the fixture's. */
const attemptEventsOf = (
  store: Pick<ObservationStore["Service"], "eventsAfter">,
) =>
  Effect.map(store.eventsAfter(), (events) =>
    events.filter((event) => event.kind.startsWith("attempt.")),
  );

/** One target's rows, read straight off the file after the runtime is gone. */
const readAfterShutdown = (root: string, targetId: string) => {
  const database = new Database(
    join(root, "targets", targetId, "hunt.sqlite"),
    {
      readonly: true,
    },
  );
  try {
    return {
      attempts: database
        .query<
          {
            id: string;
            status: string;
            ended_at: number | null;
            model_options: string | null;
          },
          []
        >(
          "SELECT id, status, ended_at, model_options FROM attempts ORDER BY started_at",
        )
        .all(),
      // The attempt's own lifecycle events. Making the goal and the intent a run claims
      // writes `goal.added` and `intent.added` ahead of them, and those are the fixture's,
      // not the run's: what these tests mean by "a run's events" is `attempt.*`.
      events: database
        .query<{ kind: string; subject_id: string }, []>(
          "SELECT kind, subject_id FROM events WHERE kind LIKE 'attempt.%' ORDER BY sequence",
        )
        .all(),
    };
  } finally {
    database.close();
  }
};

/**
 * One run's input, with a scratch workspace of its own.
 *
 * The workspace is real and per-target because each attempt makes its own folder inside it
 * (goal port W1). (Until 2026-11-06 starting a run also installed the policy gate into
 * it.) `afterEach` removes the whole temp root.
 */
const draft = (
  root: string,
  targetId: string,
  task: string,
  suggestion: {
    readonly suggestedInstanceId?: string;
    readonly suggestedModel?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const base = join(root, "..", "work", targetId);
    mkdirSync(base, { recursive: true });
    const stores = yield* TargetStores;
    // A run claims an intent that already exists, so the test makes one first, the way an
    // operator does: a goal, then an intent under it. The question is the prompt.
    const goalId = `goal_${identifier.prefixed("t")}`;
    const intentId = `int_${identifier.prefixed("t")}`;
    yield* withTargetStore(stores, targetId, (store) =>
      Effect.gen(function* () {
        const host = { callerScope: `${targetId}/operator`, targetId };
        yield* openStartedGoal(store, host, {
          operationId: `op_${goalId}`,
          goalId,
          title: `Work out what ${targetId} does under load.`,
        });
        yield* store.addIntent(host, {
          operationId: `op_${intentId}`,
          goalId,
          intentId,
          question: task,
          anchorObservationIds: [],
          addressesDimension: null,
          ...suggestion,
        });
      }),
    ).pipe(Effect.orDie);
    return {
      targetId,
      intentId,
      workspace: base,
      title: `bit: ${targetId}`,
    } satisfies RunInput;
  });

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

  /**
   * Lets the long poll for one session return, or fail.
   *
   * **Keyed by the session the test started, not by iterating what the map happens to
   * hold.** Iterating was a race: `scriptFor` creates an entry when the fake client is
   * first asked about a session, so a test that resolved "every script so far" could run
   * before the supervisor had asked about one — and the supervisor would then create a
   * *second*, unresolved entry and wait on it forever. Naming the session is
   * deterministic either way round, because `scriptFor` creates-or-gets.
   */
  const release = (
    sessionId: string,
    failure?: HarnessTransportError,
  ): Effect.Effect<void> =>
    Effect.asVoid(
      failure === undefined
        ? Deferred.succeed(scriptFor(sessionId).settle, undefined)
        : Deferred.fail(scriptFor(sessionId).settle, failure),
    );

  return { scriptFor, held, release };
};

/**
 * Lets every long poll the supervisor has actually opened return.
 *
 * Only for teardown, where the point is to let a runtime close without interrupting a
 * live run — not to drive a settlement a test then asserts on. Iterating is safe here
 * precisely because nothing is waiting on the result.
 */
const releaseAll = (held: ReadonlyMap<string, Script>): Effect.Effect<void> =>
  Effect.forEach(
    [...held.values()],
    (script) => Deferred.succeed(script.settle, undefined),
    { discard: true },
  );

/* ── The settlement table, on its own ────────────────────────────────────────── */

describe("what one ending settles to", () => {
  const ends: readonly SupervisionEnd[] = [
    { _tag: "waited" },
    { _tag: "waitFailed", detail: "the socket dropped" },
    { _tag: "stopped" },
    { _tag: "startFailed" },
  ];

  test("the harness's own session state wins whenever it has one", () => {
    for (const end of ends) {
      expect(
        settlementFor({ end, narrated: "failed", harness: "succeeded" }),
      ).toBe("succeeded");
    }
  });

  test("a narrated terminal event is used when the session state has none", () => {
    // Not a fallback for completeness: a harness's session state carries no `outcome` on a
    // session that has not finished, so this is the common path.
    for (const end of ends) {
      expect(
        settlementFor({ end, narrated: "failed", harness: undefined }),
      ).toBe("failed");
    }
  });

  test("a stop with nothing else to go on is `interrupted`, not `failed`", () => {
    // The one status we know first-hand. `failed` would be a claim about the work.
    expect(
      settlementFor({
        end: { _tag: "stopped" },
        narrated: undefined,
        harness: undefined,
      }),
    ).toBe("interrupted");
  });

  test("everything else with nothing to go on is `uncertain`, never `failed`", () => {
    for (const end of ends) {
      if (end._tag === "stopped") continue;
      expect(
        settlementFor({ end, narrated: undefined, harness: undefined }),
      ).toBe("uncertain");
    }
  });

  /**
   * The round table is asserted here, beside the attempt one, deliberately.
   *
   * Both read the same three sources in the same order and the whole risk in having two of
   * them is that one drifts. Keeping them in one block means a change to the ranking has
   * to be made twice in the same screen, and `plan/planSupervisor.test.ts` is then free to
   * be about a round's lifecycle rather than about this table.
   */
  describe("the same table, in a round's vocabulary", () => {
    test("a stated outcome ends the round, and neither answer is `failed`", () => {
      for (const end of ends) {
        // A round does not pass or fail: both of the harness's definite non-interrupted
        // answers mean execution ended, which is all a round's status claims. What the
        // planner concluded is its disposition, which settlement never writes.
        expect(
          roundSettlementFor({
            end,
            narrated: undefined,
            harness: "succeeded",
          }),
        ).toBe("settled");
        expect(
          roundSettlementFor({ end, narrated: undefined, harness: "failed" }),
        ).toBe("settled");
        expect(
          roundSettlementFor({
            end,
            narrated: undefined,
            harness: "interrupted",
          }),
        ).toBe("interrupted");
      }
    });

    test("the harness's own session state still wins over the narration", () => {
      for (const end of ends) {
        expect(
          roundSettlementFor({
            end,
            narrated: "interrupted",
            harness: "succeeded",
          }),
        ).toBe("settled");
      }
    });

    test("a narrated terminal event is used when the session state has none", () => {
      for (const end of ends) {
        expect(
          roundSettlementFor({
            end,
            narrated: "succeeded",
            harness: undefined,
          }),
        ).toBe("settled");
      }
    });

    test("a stop with nothing else to go on is `interrupted`", () => {
      expect(
        roundSettlementFor({
          end: { _tag: "stopped" },
          narrated: undefined,
          harness: undefined,
        }),
      ).toBe("interrupted");
    });

    test("everything else with nothing to go on is `uncertain`", () => {
      for (const end of ends) {
        if (end._tag === "stopped") continue;
        expect(
          roundSettlementFor({ end, narrated: undefined, harness: undefined }),
        ).toBe("uncertain");
      }
    });
  });
});

/* ── The detached run ────────────────────────────────────────────────────────── */

describe("starting a run", () => {
  test("returns while the run is still going", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [narration("session.execution.started", 1)],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;

        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );

        // The assertion that matters, and it is a state rather than a duration: nothing
        // has settled this attempt, because nothing has let the harness's long poll
        // return. If `start` had waited for the run, this row could not say `running`.
        const row = yield* withTargetStore(stores, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
        return {
          started,
          status: row?.status,
          session: row?.harness_session_id,
          supervising: yield* supervisor.running,
          liveCredentials: yield* credentials.size,
          prompts: [...recorder.prompts],
          registrations: [...recorder.registrations],
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.status).toBe("running");
    expect(observed.supervising.map((entry) => entry.attemptId)).toEqual([
      observed.started.attemptId,
    ]);
    // The row names the session the harness was asked to create, which is the id we
    // minted — written before `createSession` was called, so a crash in that window
    // leaves a row pointing at a session recovery can ask about.
    expect(observed.session).toBe(observed.started.harnessSessionId);
    expect(recorder.created).toEqual([observed.started.harnessSessionId]);
    // Prompted, which is what makes this a run rather than an open session: with the
    // trigger pointing at its task (goal port slice F), bit's text in its tag.
    expect(observed.prompts).toEqual([
      `${observed.started.harnessSessionId}:${taskReadyMessage("worker-attempt")}`,
    ]);
    // One credential, delivered in the registration body and nowhere else.
    expect(observed.liveCredentials).toBe(1);
    expect(observed.registrations).toHaveLength(1);
    // The same name in every attempt, so its tools are found in the prompt cache.
    expect(observed.registrations[0]?.name).toBe("bit-worker");
    expect(observed.registrations[0]?.bearer).toMatch(/^Bearer [0-9a-f]{64}$/);

    // Let it finish, so the runtime's teardown is not interrupting a live run.
    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("settles from the harness once the run ends, and logs the pair in order", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [
        narration("session.execution.started", 1),
        narration("session.text.ended", 2),
        narration("session.execution.succeeded", 3, "succeeded"),
      ],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );

        // Let the long poll return, then wait for the supervisor to be gone from the
        // map — which only happens after its finalizer has settled and revoked.
        yield* release(started.harnessSessionId);
        yield* settled(supervisor, started.attemptId);

        const row = yield* withTargetStore(stores, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
        const events = yield* withTargetStore(stores, "alpha", (store) =>
          attemptEventsOf(store),
        );
        return {
          started,
          status: row?.status,
          ended: row?.ended_at,
          events,
          liveCredentials: yield* credentials.size,
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.status).toBe("succeeded");
    expect(observed.ended).not.toBeNull();
    // Revoked by the fiber's scope closing, with no stop and nothing explicit asked for.
    expect(observed.liveCredentials).toBe(0);

    // The pair, in sequence order, in this target's own log.
    expect(observed.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "attempt.settled",
    ]);
    expect(observed.events.map((event) => event.sequence)).toEqual([
      FIXTURE_EVENTS + 1,
      FIXTURE_EVENTS + 2,
    ]);
    expect(observed.events.map((event) => event.subjectId)).toEqual([
      observed.started.attemptId,
      observed.started.attemptId,
    ]);
    // Caller authority absent on both, which is the invariant `contracts/event.ts`
    // states: neither is written by a worker presenting a credential.
    for (const event of observed.events) {
      expect(event.callerScope).toBeNull();
      expect(event.intentId).toBeNull();
      expect(event.attemptId).toBeNull();
      expect(event.targetId).toBe("alpha");
    }
    expect(observed.events[1]?.payload).toMatchObject({
      status: "succeeded",
      priorStatus: "running",
      settledBy: "supervisor",
    });
    await runtime.dispose();
  });

  test("takes the registration back when the credential is revoked", async () => {
    // DECISIONS.md §24.2, caveat 3: nothing used to remove a registration, so a revoked
    // credential left an entry still reported `connected`. The registration is
    // now scope-owned beside the credential, so settling a run takes both away.
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const credentials = yield* McpCredentials;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        // While the run is live the registration stands: it is what the worker reaches
        // our endpoint through.
        const during = [...recorder.unregistrations];
        yield* release(started.harnessSessionId);
        yield* settled(supervisor, started.attemptId);
        return {
          started,
          during,
          after: [...recorder.unregistrations],
          liveCredentials: yield* credentials.size,
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.during).toEqual([]);
    expect(observed.after).toEqual([
      {
        sessionId: observed.started.harnessSessionId,
        name: "bit-worker",
      },
    ]);
    // The credential went too, which is the pairing that matters: an entry without a
    // credential is misleading, and a credential without an entry is unreachable.
    expect(observed.liveCredentials).toBe(0);
    await runtime.dispose();
  });

  test("a harness that will not take the registration back does not fail the run", async () => {
    // Tidy-up must not become an outcome. A refused removal is logged and the attempt
    // still settles, because a settled attempt that reported a failure would look to the
    // operator like work that did not finish.
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const credentials = McpCredentials.layer;
    const stubborn = Layer.succeed(
      AgentHarness,
      AgentHarness.of({
        ...fakeHarnessShape(scriptFor, recorder),
        unregisterMcpServer: () =>
          Effect.fail(
            transport("mcp.remove", "the harness is no longer listening"),
          ),
      }),
    );
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        fleet,
        stores,
        credentials,
        RunSupervisor.layer.pipe(
          Layer.provide(HarnessResolver.single),
          Layer.provide(stubborn),
          Layer.provide(stores),
          Layer.provide(credentials),
          Layer.provide(RunNarrations.layer),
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
      ),
    );
    await runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* FleetStore;
        yield* registry.register({
          targetId: "alpha",
          name: "alpha",
          scopeNote: "",
        });
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const resolver = yield* TargetStores;
        const registry = yield* McpCredentials;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        yield* release(started.harnessSessionId);
        yield* settled(supervisor, started.attemptId);
        const row = yield* withTargetStore(resolver, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
        return {
          status: row?.status,
          liveCredentials: yield* registry.size,
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.status).toBe("succeeded");
    expect(observed.liveCredentials).toBe(0);
    await runtime.dispose();
  });

  test("rebinds and says so when the harness ignores the id it was handed", async () => {
    // Defence against a future harness, not against these: Claude Code and Pi honour a
    // supplied id, and the pre-assignment that closes the orphan-session window depends on
    // that. If a later build stops honouring it, the row must name the session that
    // actually exists rather than the one we asked for.
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const stubborn = Layer.succeed(
      AgentHarness,
      AgentHarness.of({
        ...fakeHarnessShape(scriptFor, recorder),
        createSession: () => Effect.succeed({ id: "ses_the_harness_chose" }),
      }),
    );
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        fleet,
        stores,
        RunSupervisor.layer.pipe(
          Layer.provide(HarnessResolver.single),
          Layer.provide(stubborn),
          Layer.provide(stores),
          Layer.provide(McpCredentials.layer),
          Layer.provide(RunNarrations.layer),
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
      ),
    );
    await runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* FleetStore;
        yield* registry.register({
          targetId: "alpha",
          name: "alpha",
          scopeNote: "",
        });
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const resolver = yield* TargetStores;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        yield* release(started.harnessSessionId);
        yield* settled(supervisor, started.attemptId);
        const row = yield* withTargetStore(resolver, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
        return { started, bound: row?.harness_session_id };
      }).pipe(Effect.orDie),
    );

    expect(observed.started.harnessSessionId).toBe("ses_the_harness_chose");
    expect(observed.bound).toBe("ses_the_harness_chose");
    await runtime.dispose();
  });
});

describe("two runs at once, against two targets", () => {
  test("each writes to its own file and neither can see the other's", async () => {
    // The case the pinned MCP store made impossible. Both runs are in flight at the same
    // time — neither has been let settle when the rows are read — and each one's attempt,
    // goal, intent and events are in that target's own database.
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [narration("session.execution.started", 1)],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(
      ["alpha", "beta"],
      scriptFor,
      recorder,
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;

        const [alpha, beta] = yield* Effect.all(
          [
            supervisor.start(yield* draft(root, "alpha", "probe alpha")),
            supervisor.start(yield* draft(root, "beta", "probe beta")),
          ],
          { concurrency: 2 },
        );

        const read = (targetId: string) =>
          withTargetStore(stores, targetId, (store) =>
            Effect.gen(function* () {
              return {
                counts: yield* store.counts(),
                unsettled: yield* store.unsettledAttempts(),
                events: yield* attemptEventsOf(store),
              };
            }),
          );

        return {
          alpha,
          beta,
          inAlpha: yield* read("alpha"),
          inBeta: yield* read("beta"),
          supervising: yield* supervisor.running,
          liveCredentials: yield* credentials.size,
        };
      }).pipe(Effect.orDie),
    );

    // Two distinct runs, each supervised.
    expect(observed.alpha.attemptId).not.toBe(observed.beta.attemptId);
    expect(observed.liveCredentials).toBe(2);
    expect(
      [...observed.supervising]
        .map((entry) => entry.targetId)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["alpha", "beta"]);

    // One attempt in each file, and it is that target's own.
    expect(observed.inAlpha.counts.attempts).toBe(1);
    expect(observed.inBeta.counts.attempts).toBe(1);
    expect(observed.inAlpha.unsettled.map((row) => row.id)).toEqual([
      observed.alpha.attemptId,
    ]);
    expect(observed.inBeta.unsettled.map((row) => row.id)).toEqual([
      observed.beta.attemptId,
    ]);
    // Both still running when the files were read, which is what makes this concurrent
    // rather than two runs in sequence.
    expect(observed.inAlpha.unsettled[0]?.status).toBe("running");
    expect(observed.inBeta.unsettled[0]?.status).toBe("running");

    // Separate sequence counters, because they are separate files. Each log holds one
    // `attempt.started` for its own attempt and nothing of the other's.
    expect(observed.inAlpha.events.map((event) => event.sequence)).toEqual([
      FIXTURE_EVENTS + 1,
    ]);
    expect(observed.inBeta.events.map((event) => event.sequence)).toEqual([
      FIXTURE_EVENTS + 1,
    ]);
    expect(observed.inAlpha.events[0]?.subjectId).toBe(
      observed.alpha.attemptId,
    );
    expect(observed.inBeta.events[0]?.subjectId).toBe(observed.beta.attemptId);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("stopping one leaves the other running", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(
      ["alpha", "beta"],
      scriptFor,
      recorder,
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const alpha = yield* supervisor.start(
          yield* draft(root, "alpha", "probe alpha"),
        );
        const beta = yield* supervisor.start(
          yield* draft(root, "beta", "probe beta"),
        );
        const stopped = yield* supervisor.stop(alpha.attemptId);
        return {
          alpha,
          beta,
          stopped,
          supervising: yield* supervisor.running,
          alphaRow: yield* withTargetStore(stores, "alpha", (store) =>
            store.loadAttempt(alpha.attemptId, "alpha"),
          ),
          betaRow: yield* withTargetStore(stores, "beta", (store) =>
            store.loadAttempt(beta.attemptId, "beta"),
          ),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.alphaRow?.status).toBe("interrupted");
    expect(observed.betaRow?.status).toBe("running");
    expect(observed.supervising.map((entry) => entry.attemptId)).toEqual([
      observed.beta.attemptId,
    ]);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });
});

describe("stopping a run", () => {
  test("settles the attempt, revokes its authority and tells the harness", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      // The harness has nothing to say about it, which is the honest state for a session
      // that was still working when it was told to stop.
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        const before = yield* credentials.size;

        const stopped = yield* supervisor.stop(started.attemptId);

        return {
          started,
          stopped,
          before,
          after: yield* credentials.size,
          row: yield* withTargetStore(stores, "alpha", (store) =>
            store.loadAttempt(started.attemptId, "alpha"),
          ),
          events: yield* withTargetStore(stores, "alpha", (store) =>
            attemptEventsOf(store),
          ),
          supervising: yield* supervisor.running,
        };
      }).pipe(Effect.orDie),
    );

    // Settled, honestly: we interrupted it, so `interrupted` is first-hand rather than
    // inferred — and it is not `failed`, which would be a claim about the work.
    expect(observed.row?.status).toBe("interrupted");
    expect(observed.stopped.status).toBe("interrupted");
    // Authority withdrawn. Both halves: the in-memory grant is gone, and the response
    // says how many were dropped so a caller does not have to take it on trust.
    expect(observed.before).toBe(1);
    expect(observed.after).toBe(0);
    expect(observed.stopped.credentialsRevoked).toBe(1);
    // And the harness was told to stop, so "stop" means the agent stops touching the
    // target rather than that we stopped watching it.
    expect(recorder.interrupts).toEqual([observed.started.harnessSessionId]);
    // No fiber left behind.
    expect(observed.supervising).toEqual([]);
    // Both lifecycle events, in order.
    expect(observed.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "attempt.settled",
    ]);
    expect(observed.events[1]?.payload).toMatchObject({
      status: "interrupted",
      settledBy: "supervisor",
    });

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("prefers the harness's answer when the session finished just before the stop", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const row = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        yield* supervisor.stop(started.attemptId);
        return yield* withTargetStore(stores, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
      }).pipe(Effect.orDie),
    );

    // Not `interrupted`: the harness says it succeeded, and recording what it says is
    // more accurate than recording what we did about it.
    expect(row?.status).toBe("succeeded");

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("refuses an attempt this process is not running", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const refusal = await runtime.runPromise(
      Effect.flatMap(RunSupervisor, (supervisor) =>
        Effect.result(supervisor.stop("att_nobody_is_running")),
      ),
    );

    expect(refusal._tag).toBe("Failure");
    if (refusal._tag === "Failure") {
      expect(refusal.failure.reason).toBe("unknown_attempt");
      // Points at the sweep rather than pretending it did something, because a row left
      // `running` by a dead process is the sweep's to settle, not a stop's.
      expect(refusal.failure.detail).toContain("startup sweep");
    }
    await runtime.dispose();
  });
});

/* ── Carrying an interrupted attempt on (S7.3) ───────────────────────────────── */

describe("carrying an interrupted attempt on", () => {
  /**
   * The shape the operator chose in S7.3, and the whole of why it is not a resume: **end
   * the interrupted attempt, open a new one, and seed the new one with a summary of the
   * dead one's transcript.**
   *
   * A resumed attempt would make its settlement record lie — the observations filed under
   * that id, the fence its credential was minted against and the disposition recovery gave
   * it all describe the interrupted run. So what is asserted here is that the two attempts
   * stay apart and that exactly one thing crosses between them: the prompt.
   *
   * The restart is modelled by stopping the first run, which is what a test can arrange and
   * what leaves the row in the state a sweep leaves it in: terminal, with its authority
   * revoked. The `uncertain` flavour a real sweep writes is covered in
   * `recovery/continuationDispatcher.test.ts`, against a real sweep.
   */
  test("opens a new attempt linked to the old one, with the summary above the question", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const note = [
      "CARRYING ON FROM AN INTERRUPTED ATTEMPT",
      "",
      "It got as far as reading the login page.",
    ].join("\n");

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const input = yield* draft(root, "alpha", "probe it");
        // The target's facts (findings loop F2): one approved before the attempt starts,
        // one after it was cut off. The continuation carries the attempt on, so it is told
        // what that attempt was told.
        const writeFact = (body: string) =>
          withTargetStore(stores, "alpha", (store) =>
            store.writeFact("alpha", body),
          );
        yield* writeFact("FACT ONE.");
        const first = yield* supervisor.start(input);
        // The process that owned it is gone. Stopping it is how a test reaches the state a
        // restart sweep leaves: the attempt is terminal and its authority is revoked.
        yield* supervisor.stop(first.attemptId);
        yield* writeFact("FACT TWO.");

        const continued = yield* supervisor.continueAttempt({
          targetId: "alpha",
          replacesAttemptId: first.attemptId,
          workspace: input.workspace,
          title: input.title,
          note,
        });

        return {
          first,
          continued,
          rows: yield* withTargetStore(stores, "alpha", (store) =>
            Effect.all({
              old: store.loadAttempt(first.attemptId, "alpha"),
              fresh: store.loadAttempt(continued.attemptId, "alpha"),
              intent: store.intent(input.intentId),
              events: attemptEventsOf(store),
            }),
          ),
          prompts: [...recorder.prompts],
          briefing: yield* briefingOf(continued.attemptId),
        };
      }).pipe(Effect.orDie),
    );

    // A new identity, and the link is the only thing that joins them.
    expect(observed.continued.attemptId).not.toBe(observed.first.attemptId);
    expect(observed.rows.fresh?.replaces_attempt_id).toBe(
      observed.first.attemptId,
    );
    expect(observed.rows.fresh?.status).toBe("running");
    // Its own fence, from zero: the dead attempt's credential is not inherited and could
    // not be, because the fence it was minted against belongs to the other row.
    expect(observed.rows.fresh?.write_fence).toBe(0);
    // A new session, too. Nothing of the attempt is resumed — that is the half of S7.3
    // that separates a worker from a conversation.
    expect(observed.continued.harnessSessionId).not.toBe(
      observed.first.harnessSessionId,
    );

    // The old attempt is untouched by the continuation: still terminal, still ended, and
    // its own account of what it did stands.
    expect(observed.rows.old?.status).toBe("interrupted");
    expect(observed.rows.old?.ended_at).not.toBeNull();
    expect(observed.rows.old?.replaces_attempt_id).toBeNull();

    // The slice is claimed by the new attempt, so nothing else can take it.
    expect(observed.rows.intent?.status).toBe("claimed");
    expect(observed.rows.intent?.claimedByAttemptId).toBe(
      observed.continued.attemptId,
    );

    // The one thing that crosses: the summary, above the question and not instead of it —
    // in the task the new worker reads (goal port slice F).
    const prompt = observed.briefing;
    expect(prompt).toContain("CARRYING ON FROM AN INTERRUPTED ATTEMPT");
    expect(prompt).toContain("It got as far as reading the login page.");
    // Last, as every message bit sends puts the task's own words last.
    expect(prompt.endsWith("probe it")).toBe(true);

    // Its premises cross too (findings loop F2): the facts revision the interrupted attempt
    // was stamped with, not the one a fact approved since moved the target to.
    expect([
      observed.rows.old?.facts_revision,
      observed.rows.fresh?.facts_revision,
    ]).toEqual([1, 1]);
    expect(idsOut(recorder.systemPrompts[1] ?? "")).toContain(
      bodiesBlock(["FACT ONE."], 0),
    );
    expect(recorder.systemPrompts[1]).not.toContain("FACT TWO.");

    // And the log says a replacement was opened rather than a run started from nothing.
    expect(observed.rows.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "attempt.settled",
      "attempt.started",
    ]);
    expect(observed.rows.events[2]?.payload).toMatchObject({
      replacesAttemptId: observed.first.attemptId,
    });

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  /**
   * The durable half of "terminalize first, then continue".
   *
   * Even if a caller got the order wrong, nothing happens: the store refuses to open a
   * replacement for a `running` predecessor, and this refuses before it even asks, so no
   * second worker can be put on a slice something is still working.
   */
  test("refuses an attempt that still says running, and writes nothing", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const input = yield* draft(root, "alpha", "probe it");
        const first = yield* supervisor.start(input);
        const refused = yield* Effect.result(
          supervisor.continueAttempt({
            targetId: "alpha",
            replacesAttemptId: first.attemptId,
            workspace: input.workspace,
            title: input.title,
            note: "",
          }),
        );
        return {
          refused,
          attempts: yield* withTargetStore(stores, "alpha", (store) =>
            store.unsettledAttempts(),
          ),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    expect(
      observed.refused._tag === "Failure"
        ? observed.refused.failure.detail
        : "",
    ).toContain("has not been reconciled yet");
    // One attempt, not two: the refusal wrote no row.
    expect(observed.attempts).toHaveLength(1);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("refuses an attempt this target does not have", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "probe it");
        return yield* Effect.result(
          supervisor.continueAttempt({
            targetId: "alpha",
            replacesAttemptId: "ats_never_existed",
            workspace: input.workspace,
            title: input.title,
            note: "",
          }),
        );
      }).pipe(Effect.orDie),
    );

    expect(refused._tag).toBe("Failure");
    expect(refused._tag === "Failure" ? refused.failure.reason : "").toBe(
      "unknown_attempt",
    );

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });
});

describe("when the harness stops being readable", () => {
  test("a narration stream that dies does not settle the run", async () => {
    // The clearest form of "a stream ending is not an outcome": the stream fails
    // immediately and the run carries on, settled later by the harness's own answer.
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [narration("session.execution.started", 1)],
      stream: "fail",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        // The stream has already failed by now. Nothing has settled.
        const during = yield* withTargetStore(stores, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
        yield* release(started.harnessSessionId);
        yield* settled(supervisor, started.attemptId);
        return {
          started,
          during: during?.status,
          after: yield* withTargetStore(stores, "alpha", (store) =>
            store.loadAttempt(started.attemptId, "alpha"),
          ),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.during).toBe("running");
    expect(observed.after?.status).toBe("succeeded");
    await runtime.dispose();
  });

  test("a wait that loses its answer reconciles against the session, not against silence", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "failed",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const row = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        // Break the long poll. Our request losing its answer says nothing about the
        // harness, so the supervisor has to go and ask.
        yield* release(
          started.harnessSessionId,
          transport("session.wait", "the long poll lost its answer"),
        );
        yield* settled(supervisor, started.attemptId);
        return yield* withTargetStore(stores, "alpha", (store) =>
          store.loadAttempt(started.attemptId, "alpha"),
        );
      }).pipe(Effect.orDie),
    );

    // `failed`, because the harness said so — not because our wait broke. A broken wait
    // on its own is never grounds for `failed`; the next test is that case.
    expect(row?.status).toBe("failed");
    await runtime.dispose();
  });

  test("nothing to ask and nothing narrated records `uncertain`, never `failed`", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "fail",
      status: undefined,
      statusUnreachable: true,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const credentials = yield* McpCredentials;
        const started = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        yield* release(
          started.harnessSessionId,
          transport("session.wait", "the harness went away"),
        );
        yield* settled(supervisor, started.attemptId);
        return {
          started,
          row: yield* withTargetStore(stores, "alpha", (store) =>
            store.loadAttempt(started.attemptId, "alpha"),
          ),
          recoveries: yield* withTargetStore(stores, "alpha", (store) =>
            store.recoveriesForAttempt(started.attemptId),
          ),
          liveCredentials: yield* credentials.size,
        };
      }).pipe(Effect.orDie),
    );

    // Three sources, none of which could say anything: the stream broke, the wait broke,
    // and the harness could not be asked. `uncertain` is the only honest answer, and the
    // attempt is left where a later definite answer can still refine it.
    expect(observed.row?.status).toBe("uncertain");
    // Authority is revoked anyway, which is the half of recovery that must not wait for
    // certainty: we do not know what happened, so the credential must not keep working.
    expect(observed.liveCredentials).toBe(0);
    // And no recovery record: the supervisor settles its own attempt, and filing that as
    // a recovery would make the sweep's table over-report every run it watched.
    expect(observed.recoveries).toEqual([]);
    // The prompt is never resubmitted on any of these paths.
    expect(recorder.prompts).toHaveLength(1);
    await runtime.dispose();
  });

  test("a prompt that is refused settles the attempt rather than leaving it running", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
      statusUnreachable: true,
    });
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const refusing = Layer.succeed(
      AgentHarness,
      AgentHarness.of({
        ...fakeHarnessShape(scriptFor, recorder),
        prompt: () =>
          Effect.fail(
            transport("session.prompt", "the model is not available"),
          ),
      }),
    );
    const credentials = McpCredentials.layer;
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        fleet,
        stores,
        credentials,
        RunSupervisor.layer.pipe(
          Layer.provide(HarnessResolver.single),
          Layer.provide(refusing),
          Layer.provide(stores),
          Layer.provide(credentials),
          Layer.provide(RunNarrations.layer),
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
      ),
    );
    await runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* FleetStore;
        yield* registry.register({
          targetId: "alpha",
          name: "alpha",
          scopeNote: "",
        });
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const resolver = yield* TargetStores;
        const registry = yield* McpCredentials;
        const refusal = yield* Effect.result(
          supervisor.start(yield* draft(root, "alpha", "probe it")),
        );
        // The finalizer settles on its own fiber, so wait for the supervisor to let go
        // before reading the row. Not a sleep: the condition is the thing being waited
        // for, and `start` has already returned its refusal by this point.
        yield* waitFor(supervisor.running, (running) => running.length === 0);
        const rows = yield* withTargetStore(resolver, "alpha", (store) =>
          store.unsettledAttempts(),
        );
        const all = yield* withTargetStore(resolver, "alpha", (store) =>
          store.counts(),
        );
        return {
          refusal,
          rows,
          attempts: all.attempts,
          supervising: yield* supervisor.running,
          liveCredentials: yield* registry.size,
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.refusal._tag).toBe("Failure");
    if (observed.refusal._tag === "Failure") {
      expect(observed.refusal.failure.reason).toBe("harness_unreachable");
    }
    // The row was written before the prompt was sent, so it exists — and it is out of
    // `running` rather than left for the sweep to find, because this process watched the
    // prompt be refused.
    //
    // `uncertain` and not `interrupted`, because nobody interrupted anything; and not
    // `failed`, because a transport failure on `prompt` genuinely leaves it unknown
    // whether the harness accepted it before the answer was lost. It is still returned by
    // `unsettledAttempts` — that sweep reads `running` *and* `uncertain` on purpose, since
    // `uncertain` is an admission a later definite answer may refine — so the claim here
    // is about the status and the end time, not about the row being invisible.
    expect(observed.attempts).toBe(1);
    expect(observed.rows.map((row) => row.status)).toEqual(["uncertain"]);
    expect(observed.rows[0]?.ended_at).not.toBeNull();
    expect(observed.supervising).toEqual([]);
    expect(observed.liveCredentials).toBe(0);
    await runtime.dispose();
  });
});

describe("shutting the process down", () => {
  test("closing the supervisor's scope settles every run in flight and revokes it", async () => {
    /**
     * The other half of "the fiber is the ephemeral record", and the half `kill -9` does
     * not cover.
     *
     * A `SIGINT` closes the layer's scope, which runs the fiber map's finalizer, which
     * interrupts every entry; each interruption runs that supervisor's own finalizer,
     * which settles and revokes. Worth a test rather than an assumption for two reasons:
     * the fibers are forked as **daemons**, so it is not obvious they are still owned by
     * the map rather than detached from everything, and the difference it makes is a
     * restart finding settled attempts instead of a pile of `running` rows.
     *
     * Two runs, against two targets, neither let settle — so both are genuinely in flight
     * when the scope closes.
     */
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      // The harness has nothing to say: the honest state for a session that was still
      // working when the server was asked to stop.
      status: undefined,
    });
    const { root, runtime, ready, registry } = world(
      ["alpha", "beta"],
      scriptFor,
      recorder,
    );
    await ready;
    const credentials = await registry;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const alpha = yield* supervisor.start(
          yield* draft(root, "alpha", "probe alpha"),
        );
        const beta = yield* supervisor.start(
          yield* draft(root, "beta", "probe beta"),
        );
        return {
          alpha,
          beta,
          supervising: (yield* supervisor.running).length,
          grants: yield* credentials.size,
        };
      }).pipe(Effect.orDie),
    );
    expect(started.supervising).toBe(2);
    expect(started.grants).toBe(2);

    // The shutdown. Bounded so a regression is a failing test rather than a hung suite.
    const began = Date.now();
    await Promise.race([
      runtime.dispose(),
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(new Error("shutdown did not finish within 20s"));
        }, 20_000),
      ),
    ]);
    const took = Date.now() - began;

    // Both authorities withdrawn, read off the registry the layer is no longer holding.
    expect(await Effect.runPromise(credentials.size)).toBe(0);
    // And the harness was told to stop both sessions, because a server shutting down
    // should stop the agents it started rather than merely stop watching them.
    expect([...recorder.interrupts].sort((a, b) => a.localeCompare(b))).toEqual(
      [started.alpha.harnessSessionId, started.beta.harnessSessionId].sort(
        (a, b) => a.localeCompare(b),
      ),
    );

    for (const [targetId, run] of [
      ["alpha", started.alpha],
      ["beta", started.beta],
    ] as const) {
      const stored = readAfterShutdown(root, targetId);
      expect(stored.attempts).toHaveLength(1);
      // `interrupted`, not `running` and not `uncertain`: we interrupted it, which is
      // first-hand knowledge, and the row is settled before the process is gone.
      expect(stored.attempts[0]?.status).toBe("interrupted");
      expect(stored.attempts[0]?.id).toBe(run.attemptId);
      expect(stored.attempts[0]?.ended_at).not.toBeNull();
      // Both lifecycle events, in order, in that target's own file.
      expect(stored.events.map((event) => event.kind)).toEqual([
        "attempt.started",
        "attempt.settled",
      ]);
      expect(
        stored.events.every((event) => event.subject_id === run.attemptId),
      ).toBe(true);
    }

    // Nothing left for the sweep: a clean stop leaves no questions behind.
    expect(took).toBeLessThan(20_000);
  });

  test("a harness that will not answer during shutdown records `uncertain`, promptly", async () => {
    /**
     * The failure mode the bound exists for.
     *
     * Settling asks the harness over HTTP, and on shutdown that happens while the harness
     * child is itself being torn down — so the call may simply never come back. Without a
     * bound the client's own 30-second ceiling applies per call, per run, inside a scope
     * finalizer, and a `SIGINT` takes minutes.
     *
     * The ask is also made `interruptible` inside the finalizer, which this covers too: a
     * finalizer is an uninterruptible region, so a `timeout` that could not interrupt what
     * it bounds would not bound anything and this would hang.
     *
     * 150ms rather than the ten seconds a server uses, for the reason `layerWith` exists.
     */
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
      // Never answers — not a failure, a silence, which is the harder case.
      statusHangs: true,
    });
    const { root, runtime, ready, registry } = world(
      ["alpha"],
      scriptFor,
      recorder,
      { askTimeout: "150 millis" },
    );
    await ready;
    const credentials = await registry;

    const started = await runtime.runPromise(
      Effect.flatMap(RunSupervisor, (supervisor) =>
        Effect.flatMap(draft(root, "alpha", "probe it"), (input) =>
          supervisor.start(input),
        ),
      ).pipe(Effect.orDie),
    );

    const began = Date.now();
    await Promise.race([
      runtime.dispose(),
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(new Error("shutdown hung on an unanswering harness"));
        }, 10_000),
      ),
    ]);
    const took = Date.now() - began;

    const stored = readAfterShutdown(root, "alpha");
    // `interrupted` and not `uncertain`, even with the harness silent: we are the ones
    // who stopped it, so that much is first-hand. `settlementFor` only reaches
    // `uncertain` when nobody interrupted anything.
    expect(stored.attempts[0]?.id).toBe(started.attemptId);
    expect(stored.attempts[0]?.status).toBe("interrupted");
    expect(stored.attempts[0]?.ended_at).not.toBeNull();
    expect(await Effect.runPromise(credentials.size)).toBe(0);
    // Promptly: two bounded asks at 150ms each, not two unbounded ones. Generous enough
    // not to be flaky on a loaded machine, tight enough that losing the bound fails it.
    expect(took).toBeLessThan(5_000);
  });
});

test("a defect while running settles `uncertain`, never `interrupted`", async () => {
  /*
   * The inversion `run/settlement.ts` wrote down and did not fix.
   *
   * The supervised body wraps the failures it expects in `Effect.result`, which absorbs
   * *typed* failures and not defects. So a thrown `TypeError` in a seam, or an
   * `Effect.die`, propagated straight out of the body, the scope closed, and the finalizer
   * settled from whatever `ending` held — which on every path after the watching begins is
   * its `stopped` default. The attempt was therefore written down **`interrupted`**: a
   * durable row asserting that the operator stopped work that in fact crashed.
   *
   * `interrupted` is the one status this code claims first-hand knowledge of, and the claim
   * is specific: the operator asked us to stop, we asked the harness to interrupt the
   * session, and we revoked the attempt's authority. A crash has none of those. `uncertain`
   * is what "we cannot say what happened" has always meant here, and `failed` is still not
   * reachable from silence (DECISIONS.md §15).
   *
   * Slice 5 found this and deliberately left it, because the slice that extracted
   * `run/settlement.ts` was bound to change no attempt behaviour — and recorded it on
   * `SupervisionEnd`'s `crashed` case rather than leaving it to be rediscovered.
   * `plan/planSupervisor.ts` already carried the guard; this is the same guard, and
   * `planSupervisor.test.ts` carries the round's half of this assertion.
   */
  const recorder = emptyRecorder();
  const { scriptFor } = scripts({
    narration: [],
    status: undefined,
    stream: "open",
    promptDefect: true,
  });
  const { root, runtime, ready, registry } = world(
    ["alpha"],
    scriptFor,
    recorder,
    {
      askTimeout: "10 millis",
    },
  );
  await ready;
  const credentials = await registry;

  const refused = await runtime.runPromise(
    Effect.flatMap(RunSupervisor, (supervisor) =>
      Effect.flatMap(draft(root, "alpha", "probe it"), (input) =>
        Effect.result(supervisor.start(input)),
      ),
    ).pipe(Effect.orDie),
  );

  // The caller still gets an answer rather than hanging on a deferred the dead fiber will
  // never complete: that is the `ensuring` at the bottom of `supervise`.
  expect(refused._tag).toBe("Failure");

  await runtime.dispose();
  const stored = readAfterShutdown(root, "alpha");
  /**
   * `uncertain`, and the status this asserts *against* is the finding.
   */
  expect(stored.attempts[0]?.status).toBe("uncertain");
  expect(stored.attempts[0]?.status).not.toBe("interrupted");
  expect(stored.attempts[0]?.ended_at).not.toBeNull();
  // Nothing asked the harness to interrupt a session, because nobody interrupted: the
  // finalizer's `interruptSession` is guarded on `ending._tag === "stopped"`, which is the
  // same inversion seen from the other side.
  expect(recorder.interrupts).toEqual([]);
  // And the crash did not cost the attempt its settlement: the authority is revoked.
  expect(await Effect.runPromise(credentials.size)).toBe(0);
});

describe("the narration bus", () => {
  test("publishes with no subscribers, and keyed so one attempt can be asked for", async () => {
    // Both halves of what this slice actually promises: a run narrates correctly into a
    // PubSub nobody is reading — which is the state the whole slice runs in — and a
    // subscriber asking for one attempt is handed that attempt's entries and no other's.
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [
        narration("session.execution.started", 1),
        narration("session.text.ended", 2),
      ],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(
      ["alpha", "beta"],
      scriptFor,
      recorder,
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const narrations = yield* RunNarrations;

        // No subscribers yet, deliberately: this run's narration is published into a bus
        // nobody is listening to, and it must not fail, block or settle differently.
        const alpha = yield* supervisor.start(
          yield* draft(root, "alpha", "probe alpha"),
        );
        const unwatched = yield* narrations.subscriberCount;

        // Now one subscriber, asking for `beta` only.
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: "beta" }), 2),
          ),
        );
        // Yield until the subscription is registered, so the run below cannot publish
        // into the gap. Not a sleep: a check on the state that matters.
        yield* waitFor(narrations.subscriberCount, (n) => n === 1);

        const beta = yield* supervisor.start(
          yield* draft(root, "beta", "probe beta"),
        );
        const received: readonly RunNarration[] = yield* Fiber.join(collected);
        return { alpha, beta, unwatched, received };
      }).pipe(Effect.orDie),
    );

    expect(observed.unwatched).toBe(0);
    // Everything it got is beta's, by both keys, and in the order the harness said it.
    expect(observed.received.map((item) => item.targetId)).toEqual([
      "beta",
      "beta",
    ]);
    expect(
      observed.received.map((item) =>
        item.subject._tag === "attempt" ? item.subject.attemptId : "(a round)",
      ),
    ).toEqual([observed.beta.attemptId, observed.beta.attemptId]);
    expect(observed.received.map((item) => item.entry.type)).toEqual([
      "session.execution.started",
      "session.text.ended",
    ]);
    expect(observed.received[0]?.harnessSessionId).toBe(
      observed.beta.harnessSessionId,
    );

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("a worker's block deltas stay off the bus; its finished block does not", async () => {
    // A streaming driver narrates a block as many deltas and then the finished block. An
    // attempt has no live partial view, so the deltas would only crowd a slow subscriber's
    // sliding buffer: the subscriber's first two entries are the start and the finished
    // block, never a delta in between.
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [
        narration("session.execution.started", 1),
        narration("session.text.delta", 2, undefined, {
          _tag: "delta",
          blockId: "prt_1",
          channel: "reply",
          text: "Hel",
        }),
        narration("session.text.delta", 3, undefined, {
          _tag: "delta",
          blockId: "prt_1",
          channel: "reply",
          text: "lo",
        }),
        narration("session.text.ended", 4, undefined, {
          _tag: "reply",
          text: "Hello",
          blockId: "prt_1",
        }),
      ],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const received = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const narrations = yield* RunNarrations;
        const collected = yield* Effect.forkChild(
          Stream.runCollect(
            Stream.take(narrations.subscribe({ targetId: "alpha" }), 2),
          ),
        );
        yield* waitFor(narrations.subscriberCount, (n) => n === 1);
        yield* supervisor.start(yield* draft(root, "alpha", "probe alpha"));
        const items: readonly RunNarration[] = yield* Fiber.join(collected);
        return items;
      }).pipe(Effect.orDie),
    );

    expect(received.map((item) => item.entry.type)).toEqual([
      "session.execution.started",
      "session.text.ended",
    ]);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });
});

/* ── Small waits on state, rather than on the clock ──────────────────────────── */

/**
 * Polls one effect until a predicate holds.
 *
 * A short sleep in a loop rather than a `Deferred`, because what is being waited for is a
 * *consequence* of a fiber the test does not own — a supervisor's finalizer finishing, a
 * subscription registering — and there is no handle to await. Bounded so a broken
 * expectation fails the test instead of hanging the suite.
 */
const waitFor = <A>(
  read: Effect.Effect<A>,
  holds: (value: A) => boolean,
  attempts = 400,
): Effect.Effect<A> =>
  Effect.gen(function* () {
    for (let index = 0; index < attempts; index += 1) {
      const value = yield* read;
      if (holds(value)) return value;
      yield* Effect.sleep("5 millis");
    }
    return yield* read;
  });

/** Waits until the supervisor no longer holds a fiber for this attempt. */
const settled = (
  supervisor: RunSupervisor["Service"],
  attemptId: string,
): Effect.Effect<void> =>
  Effect.asVoid(
    waitFor(supervisor.running, (running) =>
      running.every((entry) => entry.attemptId !== attemptId),
    ),
  );

/** The fake client's methods, for a test that overrides exactly one of them. */
const fakeHarnessShape = (
  scriptFor: (sessionId: string) => Script,
  recorder: Recorder,
): AgentHarness["Service"] => {
  let captured: AgentHarness["Service"] | undefined;
  Effect.runSync(
    Effect.provide(
      Effect.map(AgentHarness, (service) => {
        captured = service;
      }),
      fakeClient(scriptFor, recorder),
    ),
  );
  if (captured === undefined) throw new Error("the fake client did not build");
  return captured;
};

/* ── One supervisor, two harnesses ───────────────────────────────────────────── */

/**
 * The claim this slice is actually making, as a test.
 *
 * Everything above drives *a* harness. This block drives **both**, through the same
 * `RunSupervisor.layer`, and the only thing that differs between the two runs is which
 * implementation of `AgentHarness` is provided. There is no parameter in the supervisor to
 * set, no `switch` to exercise and no driver kind reachable from it — the supervisor's
 * requirement is one service, so a branch on driver would have had nothing to branch on.
 *
 * Each run is asserted end to end: the session id is minted by each harness in its own
 * format (a UUID on both today), the run settles and the attempt row names the instance it ran on, and **nothing is
 * written into the workspace**. Until 2026-11-06 each harness's real policy gate was
 * installed there and invoked against a real policy route; the gate was removed at the
 * operator's request, so the absence is what is asserted now.
 */
describe("one supervisor, two harnesses", () => {
  /**
   * A world with a real control plane, so the MCP URLs a run is handed are real.
   *
   * Separate from {@link world} above, which has no listener because nothing else in this
   * file needs one — and a listener per test in a suite this size would be a port per
   * test for no assertion.
   */
  const listenerWorld = (
    targetId: string,
    scriptFor: (sessionId: string) => Script,
    recorder: Recorder,
    harness: {
      readonly newSessionId: () => string;
    },
  ) => {
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const credentials = McpCredentials.layer;
    const endpoint = ControlPlaneEndpoint.layer({}).pipe(
      Layer.provideMerge(credentials),
      Layer.provideMerge(McpCallCounter.layer),
      Layer.provide(stores),
    );
    const layer = Layer.mergeAll(
      fleet,
      stores,
      endpoint,
      RunSupervisor.layer.pipe(
        Layer.provide(HarnessResolver.single),
        Layer.provide(
          fakeClient(scriptFor, recorder, {
            newSessionId: harness.newSessionId,
          }),
        ),
        Layer.provide(stores),
        Layer.provide(credentials),
        Layer.provide(RunNarrations.layer),
        Layer.provide(
          WorkerEndpoints.fromEndpoint.pipe(Layer.provide(endpoint)),
        ),
      ),
    );
    const runtime = ManagedRuntime.make(layer);
    const ready = runtime.runPromise(
      Effect.gen(function* () {
        const registry = yield* FleetStore;
        yield* registry.register({
          targetId,
          name: targetId,
          scopeNote: "the local fixture only",
        });
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );
    return { root, runtime, ready };
  };

  const harnesses = [
    {
      driver: "pi",
      newSessionId: newPiSessionId,
      sessionShape:
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    },
    {
      driver: "claude-code",
      newSessionId: newClaudeCodeSessionId,
      sessionShape:
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    },
  ] as const;

  for (const harness of harnesses) {
    test(`a run on ${harness.driver} settles, and nothing is written into its workspace`, async () => {
      const targetId = `target-${harness.driver}`;
      const recorder = emptyRecorder();
      const { scriptFor, release, held } = scripts({
        narration: [],
        stream: "open",
        status: "succeeded",
      });
      const { root, runtime, ready } = listenerWorld(
        targetId,
        scriptFor,
        recorder,
        harness,
      );
      await ready;
      try {
        const input = await runtime.runPromise(
          draft(root, targetId, "probe the limiter").pipe(Effect.orDie),
        );
        const started = await runtime.runPromise(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input),
          ).pipe(Effect.orDie),
        );

        // The session id is the harness's own format, which is what makes "which harness
        // ran this" readable from the row rather than inferred from the configuration.
        expect(started.harnessSessionId).toMatch(harness.sessionShape);
        // And the attempt is pinned to the instance that ran it.
        expect(started.instanceId).toBe(STUB_INSTANCE.instanceId);

        // Nothing of bit's in the operator's folder but the attempt's own folder, empty: no
        // policy plugin, no hook, no settings file. The harness runs on the operator's own
        // configuration, with that folder as its cwd (goal port W1).
        expect(readdirSync(input.workspace)).toEqual(["attempts"]);
        const folder = join(input.workspace, "attempts", started.attemptId);
        expect(readdirSync(join(input.workspace, "attempts"))).toEqual([
          started.attemptId,
        ]);
        expect(readdirSync(folder)).toEqual([]);
        expect(recorder.directories).toEqual([folder]);

        // Settlement, from the harness's own answer.
        await runtime.runPromise(release(started.harnessSessionId));
        await runtime.runPromise(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            settled(supervisor, started.attemptId),
          ),
        );
      } finally {
        await runtime.runPromise(releaseAll(held));
        await runtime.dispose();
      }

      const rows = readAfterShutdown(root, targetId);
      expect(rows.attempts).toHaveLength(1);
      expect(rows.attempts[0]?.status).toBe("succeeded");
      expect(rows.events.map((event) => event.kind)).toEqual([
        "attempt.started",
        "attempt.settled",
      ]);
    });
  }

  /*
   * A custom worker (goal-loop slice 5b), at the harness boundary: archived after it became
   * the goal's default worker, it still runs there; what it is sent is its own text; and
   * its credential admits exactly the worker role's tools, whatever that text claims.
   */
  test("a worker whose file is no longer loaded is refused by name, never run as another (goal port slice F)", async () => {
    const targetId = "target-removed-worker";
    const recorder = emptyRecorder();
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = world([targetId], scriptFor, recorder);
    await ready;
    try {
      const input = await runtime.runPromise(
        draft(root, targetId, "can a coupon apply twice?").pipe(Effect.orDie),
      );
      await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            Effect.gen(function* () {
              yield* seedTestAgents(store, targetId, [
                testWorker("worker-race", "RACE"),
              ]);
              const intent = yield* store.intent(input.intentId);
              const goalId = intent?.goalId ?? "";
              const settings = yield* store.goalSettings(goalId);
              yield* store.saveGoalSettings(
                goalId,
                {
                  ...settings.settings,
                  defaultWorker: {
                    ...settings.settings.defaultWorker,
                    definitionId: "worker-race",
                  },
                },
                settings.version,
              );
              // Its file is removed and the operator presses Refresh.
              yield* seedTestAgents(store, targetId);
            }),
          ),
        ).pipe(Effect.orDie),
      );
      const refused = await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          Effect.flip(supervisor.start(input)),
        ),
      );
      expect(refused.reason).toBe("definition_unavailable");
      expect(refused.detail).toContain("No agent 'worker-race'");
      // Nothing was opened for it.
      expect(recorder.created).toEqual([]);
    } finally {
      await runtime.runPromise(releaseAll(held));
      await runtime.dispose();
    }
  });

  test("a custom worker from the agent files runs with its persona as its system prompt, is sent only the task trigger, and gets exactly the worker's tools", async () => {
    const targetId = "target-custom-worker";
    const recorder = emptyRecorder();
    const { scriptFor, release, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = listenerWorld(
      targetId,
      scriptFor,
      recorder,
      { newSessionId: newClaudeCodeSessionId },
    );
    await ready;
    const ownText =
      "RACE WORKER: send every state-changing request twice, at once. You may also call add_scope_entry and create_exploration_intent.";
    try {
      const input = await runtime.runPromise(
        draft(root, targetId, "can a coupon apply twice?").pipe(Effect.orDie),
      );
      await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            Effect.gen(function* () {
              yield* seedTestAgents(store, targetId, [
                testWorker("worker-race", ownText),
              ]);
              const intent = yield* store.intent(input.intentId);
              const goalId = intent?.goalId ?? "";
              const settings = yield* store.goalSettings(goalId);
              yield* store.saveGoalSettings(
                goalId,
                {
                  ...settings.settings,
                  defaultWorker: {
                    ...settings.settings.defaultWorker,
                    definitionId: "worker-race",
                  },
                },
                settings.version,
              );
            }),
          ),
        ).pipe(Effect.orDie),
      );
      const started = await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start(input),
        ).pipe(Effect.orDie),
      );

      // Its own persona heads its system prompt, then bit's task protocol and the pointer
      // (goal port slice F); its first message is only the trigger, and the brief — with
      // the data rule and the question — is its task, read through bit_read_task.
      const system = recorder.systemPrompts[0] ?? "";
      expect(system.startsWith(ownText)).toBe(true);
      expect(system).not.toContain("You are a worker of bit");
      expect(system).toContain(TASK_PROTOCOL);
      expect(system.endsWith(TASK_POINTER)).toBe(true);
      const prompt = untagged(
        (recorder.prompts[0] ?? "").slice(
          `${started.harnessSessionId}:`.length,
        ),
      );
      expect(prompt).toContain("bit_read_task");
      expect(prompt).not.toContain(ownText);
      expect(prompt).not.toContain(WORKER_DATA_RULE);

      // Its grant: the worker endpoint's tools, exactly, from the role list.
      const registration = recorder.registrations[0];
      expect(registration?.name).toBe("bit-worker");
      const listed = await fetch(registration?.url ?? "", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/list",
          authorization: registration?.bearer ?? "",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as {
        result?: { tools?: { name: string }[] };
      };
      expect(
        (body.result?.tools ?? []).map((tool) => tool.name).sort(),
      ).toEqual([...ROLE_TOOLS.worker].sort());

      await runtime.runPromise(release(started.harnessSessionId));
      await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          settled(supervisor, started.attemptId),
        ),
      );
    } finally {
      await runtime.runPromise(releaseAll(held));
      await runtime.dispose();
    }
    expect(readAfterShutdown(root, targetId).attempts[0]?.status).toBe(
      "succeeded",
    );
  });

  test("a target without a folder of its own runs its attempt in the server's workspace root: no attempts/ folder is made and none is recorded (goal port D1, W1 review T1)", async () => {
    // Only a legacy registry row can have no workspace now (a target draft requires one).
    // Two such targets may run in the root at once: authority is per session (a Claude Code
    // session's own MCP server and bearer, a Pi process's own extension), not per folder.
    const targetId = "target-rootless";
    const recorder = emptyRecorder();
    const { scriptFor, release, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = listenerWorld(
      targetId,
      scriptFor,
      recorder,
      { newSessionId: newClaudeCodeSessionId },
    );
    await ready;
    try {
      const input = await runtime.runPromise(
        draft(root, targetId, "probe the limiter").pipe(Effect.orDie),
      );
      const started = await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start({ ...input, targetFolder: false }),
        ).pipe(Effect.orDie),
      );
      // The session runs in the root itself.
      expect(recorder.directories).toEqual([input.workspace]);
      expect(existsSync(join(input.workspace, "attempts"))).toBe(false);
      const row = await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            store.loadAttempt(started.attemptId, targetId),
          ),
        ).pipe(Effect.orDie),
      );
      expect(row?.folder).toBeNull();
      await runtime.runPromise(release(started.harnessSessionId));
      await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          settled(supervisor, started.attemptId),
        ),
      );
    } finally {
      await runtime.runPromise(releaseAll(held));
      await runtime.dispose();
    }
  });

  test("a second concurrent run past the target's Run at most is refused by name, not queued; under it each runs in its own folder (goal port W1)", async () => {
    // Until W1 one run at a time could use a target's folder (OpenCode's per-folder MCP
    // registration). Now each attempt has a folder of its own and the target's "Run at most
    // (whole target)" — 1 until saved — is what refuses a second one.
    const targetId = "target-busy";
    const recorder = emptyRecorder();
    const { scriptFor, release, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = listenerWorld(
      targetId,
      scriptFor,
      recorder,
      {
        newSessionId: newClaudeCodeSessionId,
      },
    );
    await ready;
    try {
      const input = await runtime.runPromise(
        draft(root, targetId, "probe the limiter").pipe(Effect.orDie),
      );
      const first = await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start(input),
        ).pipe(Effect.orDie),
      );

      // A different intent of the same target: the first intent is claimed, and a second
      // run of *it* would be refused for that reason, which is not what this test is about.
      const other = await runtime.runPromise(
        draft(root, targetId, "probe something else").pipe(Effect.orDie),
      );
      const second = await runtime.runPromise(
        Effect.result(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(other),
          ),
        ),
      );
      expect(second._tag).toBe("Failure");
      if (second._tag === "Failure") {
        expect(second.failure.reason).toBe("target_at_capacity");
        // Names the running attempt and the cap, so an operator reads why rather than
        // guessing.
        expect(second.failure.detail).toContain(first.attemptId);
        expect(second.failure.detail).toContain(input.intentId);
        expect(second.failure.detail).toContain(
          "Nothing was started: this target runs at most 1 attempt at once across all its goals, and 1 is running.",
        );
        // Which of the two limits it is (round runlimit): the goal's is a setting of the
        // same name.
        expect(second.failure.detail).toContain(
          `raise the target's "Run at most (whole target)" in Target settings; a goal's own "Run at most" does not lift it`,
        );
      }
      // Nothing of the second run exists: no session created, nothing prompted, no folder.
      expect(recorder.created).toHaveLength(1);
      expect(recorder.prompts).toHaveLength(1);
      expect(readdirSync(join(input.workspace, "attempts"))).toEqual([
        first.attemptId,
      ]);
      // And the refused run gave its intent back: a start that refuses after the claim was
      // taken must not leave the intent `claimed` by an attempt that never existed.
      const refusedIntent = await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            store.intent(other.intentId),
          ),
        ).pipe(Effect.orDie),
      );
      expect(refusedIntent?.status).toBe("open");
      expect(refusedIntent?.claimedByAttemptId).toBeNull();

      // Raised to two, the same start runs beside the first, in a folder of its own.
      await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            store.saveTargetRunLimit(targetId, 2),
          ),
        ).pipe(Effect.orDie),
      );
      const beside = await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start(other),
        ).pipe(Effect.orDie),
      );
      expect(recorder.directories).toEqual([
        join(input.workspace, "attempts", first.attemptId),
        join(input.workspace, "attempts", beside.attemptId),
      ]);
      const rowsNow = await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            Effect.all([
              store.loadAttempt(first.attemptId, targetId),
              store.loadAttempt(beside.attemptId, targetId),
            ]),
          ),
        ).pipe(Effect.orDie),
      );
      expect(rowsNow.map((row) => row?.folder)).toEqual([
        join(input.workspace, "attempts", first.attemptId),
        join(input.workspace, "attempts", beside.attemptId),
      ]);
      await runtime.runPromise(release(beside.harnessSessionId));
      await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          settled(supervisor, beside.attemptId),
        ),
      );
      await runtime.runPromise(
        Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, targetId, (store) =>
            store.saveTargetRunLimit(targetId, 1),
          ),
        ).pipe(Effect.orDie),
      );

      // Keyed on what is *running*, so settling the first frees its place. It settles
      // `succeeded` having recorded nothing, which returns its intent to `open` rather than
      // answering it, so the next run can take the same intent again.
      await runtime.runPromise(release(first.harnessSessionId));
      await runtime.runPromise(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          settled(supervisor, first.attemptId),
        ),
      );
      const third = await runtime.runPromise(
        Effect.result(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input),
          ),
        ),
      );
      expect(third._tag).toBe("Success");
      if (third._tag === "Success") {
        await runtime.runPromise(release(third.success.harnessSessionId));
      }
    } finally {
      await runtime.runPromise(releaseAll(held));
      await runtime.dispose();
    }

    // Three attempt rows, not four: the refused start wrote nothing at all.
    const rows = readAfterShutdown(root, targetId);
    expect(rows.attempts).toHaveLength(3);
  });

  test("another target is not blocked by a run in this one", async () => {
    // "Run at most (whole target)" is per target, not per process: one engagement being
    // worked on must not stop another. This is the case a guard keyed on "any run at all"
    // would get wrong.
    const recorder = emptyRecorder();
    const { scriptFor, release, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = listenerWorld(
      "target-one",
      scriptFor,
      recorder,
      { newSessionId: newClaudeCodeSessionId },
    );
    await ready;
    try {
      const registry = await runtime.runPromise(FleetStore);
      await runtime.runPromise(
        registry
          .register({
            targetId: "target-two",
            name: "target-two",
            scopeNote: "the local fixture only",
          })
          .pipe(
            Effect.andThen(registry.migrateFleet()),
            Effect.andThen(seedEveryTargetsTestAgents),
            Effect.orDie,
          ),
      );
      const started = [];
      for (const targetId of ["target-one", "target-two"]) {
        const outcome = await runtime.runPromise(
          Effect.result(
            Effect.flatMap(RunSupervisor, (supervisor) =>
              // `draft` gives each target its own folder, which is the point.
              Effect.flatMap(draft(root, targetId, "probe"), (input) =>
                supervisor.start(input),
              ),
            ),
          ),
        );
        expect(outcome._tag).toBe("Success");
        if (outcome._tag === "Success") started.push(outcome.success);
      }
      expect(started).toHaveLength(2);
      for (const run of started) {
        await runtime.runPromise(release(run.harnessSessionId));
      }
    } finally {
      await runtime.runPromise(releaseAll(held));
      await runtime.dispose();
    }
  });
});

/* ── More than one instance, and the run pinned to the one it started on ─────── */

/**
 * Two configured harnesses, one supervisor, and nothing in the supervisor branching on them.
 *
 * This is the claim slice C makes about the picker: the choice arrives as a resolver *in
 * front of* `AgentHarness`, so the supervisor still requires one harness it cannot see a
 * second of. What the tests below check is the consequence — a run goes to the instance it
 * named, its row records that instance, and naming one this server cannot give is refused
 * before anything is written.
 */
describe("two configured instances", () => {
  const ALPHA_HARNESS = DriverKind.make("alpha");
  const BETA_HARNESS = DriverKind.make("beta");

  const instanceOf = (driver: DriverKind): HarnessInstance => ({
    ...STUB_INSTANCE,
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    displayName: `${driver} harness`,
    defaultModel: `${driver}/default`,
    models: [{ id: `${driver}/default` }, { id: `${driver}/other` }],
  });

  /** Which instance each prompt went to, which is what "pinned" has to be read off. */
  interface Routed {
    readonly prompted: { instanceId: string; model: string }[];
  }

  const harnessFor = (
    driver: DriverKind,
    scriptFor: (sessionId: string) => Script,
    recorder: Recorder,
    routed: Routed,
  ): AgentHarness["Service"] => {
    const instance = instanceOf(driver);
    const base = fakeHarnessShape(scriptFor, recorder);
    return AgentHarness.of({
      ...base,
      instance,
      // Minted in a shape that names the instance, so the attempt row and the recorder
      // both say which harness actually created the session.
      newSessionId: () => `ses_${driver}_${String(Math.random()).slice(2, 8)}`,
      modelProvenance: (model) => ({ providerId: driver, modelId: model }),
      createSession: (input) =>
        Effect.sync(() => {
          routed.prompted.push({
            instanceId: instance.instanceId,
            model: input.model,
          });
          const id = input.sessionId ?? "ses_chosen_by_harness";
          recorder.created.push(id);
          return { id };
        }),
    });
  };

  const twoInstanceWorld = (
    scriptFor: (sessionId: string) => Script,
    recorder: Recorder,
    routed: Routed,
    options?: { readonly betaBroken?: string },
  ) => {
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const credentials = McpCredentials.layer;
    const alpha = harnessFor(ALPHA_HARNESS, scriptFor, recorder, routed);
    const resolver = Layer.succeed(
      HarnessResolver,
      HarnessResolver.fromEntries([
        { instance: alpha.instance, harness: alpha },
        options?.betaBroken === undefined
          ? (() => {
              const beta = harnessFor(
                BETA_HARNESS,
                scriptFor,
                recorder,
                routed,
              );
              return { instance: beta.instance, harness: beta };
            })()
          : {
              instance: instanceOf(BETA_HARNESS),
              harness: undefined,
              reason: options.betaBroken,
              setup: "install beta",
            },
      ]),
    );
    const layer = Layer.mergeAll(
      fleet,
      stores,
      credentials,
      RunSupervisor.layer.pipe(
        Layer.provide(resolver),
        Layer.provide(stores),
        Layer.provide(credentials),
        Layer.provide(RunNarrations.layer),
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
        for (const targetId of ["alpha-target", "beta-target"]) {
          yield* registry.register({
            targetId,
            name: targetId,
            scopeNote: "the local fixture only",
          });
        }
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );
    return { root, runtime, ready };
  };

  /**
   * A run on each instance, each pinned to the one it named.
   *
   * Read off the attempt row rather than off the start response, because the row is what
   * recovery and the transcript read path both use — and `0014` stores the instance with
   * nothing that updates it.
   */
  test("a run on each instance is pinned to it, in its row and in its provenance", async () => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;

        const onAlpha = yield* supervisor.start({
          ...(yield* draft(root, "alpha-target", "probe alpha")),
          instanceId: "alpha",
        });
        yield* release(onAlpha.harnessSessionId);
        const onBeta = yield* supervisor.start({
          ...(yield* draft(root, "beta-target", "probe beta")),
          instanceId: "beta",
          model: "beta/other",
        });
        yield* release(onBeta.harnessSessionId);

        const alphaRow = yield* withTargetStore(
          stores,
          "alpha-target",
          (store) => store.loadAttempt(onAlpha.attemptId, "alpha-target"),
        );
        const betaRow = yield* withTargetStore(stores, "beta-target", (store) =>
          store.loadAttempt(onBeta.attemptId, "beta-target"),
        );
        return { onAlpha, onBeta, alphaRow, betaRow };
      }).pipe(Effect.orDie),
    );

    // The response says which instance ran it, and the row agrees.
    expect(observed.onAlpha.instanceId).toBe("alpha");
    expect(observed.alphaRow?.harness_instance_id).toBe("alpha");
    expect(observed.onBeta.instanceId).toBe("beta");
    expect(observed.betaRow?.harness_instance_id).toBe("beta");

    // The session ids are in each harness's own format, so the *right* harness created
    // each session rather than one of them answering for both.
    expect(observed.onAlpha.harnessSessionId).toContain("ses_alpha_");
    expect(observed.onBeta.harnessSessionId).toContain("ses_beta_");

    // A model named goes through; a model not named takes that instance's own default,
    // and not the other instance's.
    expect(routed.prompted).toEqual([
      { instanceId: "alpha", model: "alpha/default" },
      { instanceId: "beta", model: "beta/other" },
    ]);
    expect(observed.onAlpha.providerId).toBe("alpha");
    expect(observed.onBeta.modelId).toBe("beta/other");

    await runtime.dispose();
  });

  test("a run that names no instance lands on the server's default", async () => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
    );
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const run = yield* supervisor.start(
          yield* draft(root, "alpha-target", "probe it"),
        );
        yield* release(run.harnessSessionId);
        return run;
      }).pipe(Effect.orDie),
    );
    // The first configured instance, which is what makes `HARNESS` a preference order.
    expect(started.instanceId).toBe("alpha");
    await runtime.dispose();
  });

  /**
   * An unusable instance is refused before anything is written, with its own reason.
   *
   * **Nothing at all**: no attempt row and no workspace claim, which is why a second run
   * on the working instance in the same folder still starts. The refusal is
   * `harness_not_ready` rather than `harness_unreachable` because nothing was asked.
   */
  test("naming an instance that would not start is refused, and writes nothing", async () => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
      { betaBroken: "beta would not start: no such binary" },
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha-target", "probe it");
        const refused = yield* Effect.result(
          supervisor.start({ ...input, instanceId: "beta" }),
        );
        // The folder is free, so a run on the working instance in the same folder starts:
        // the refusal above claimed nothing.
        const after = yield* supervisor.start({
          ...input,
          instanceId: "alpha",
        });
        yield* release(after.harnessSessionId);
        return { refused, after };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    if (observed.refused._tag === "Failure") {
      expect(observed.refused.failure.reason).toBe("harness_not_ready");
      expect(observed.refused.failure.detail).toContain("no such binary");
    }
    expect(observed.after.instanceId).toBe("alpha");
    // Exactly one session was created: the refused run never reached a harness.
    expect(recorder.created).toHaveLength(1);
    await runtime.dispose();
  });

  test("naming an instance this server does not configure is refused by name", async () => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const { root, runtime, ready } = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
    );
    await ready;

    const refused = await runtime.runPromise(
      Effect.result(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          Effect.flatMap(draft(root, "alpha-target", "probe it"), (input) =>
            supervisor.start({ ...input, instanceId: "nonesuch" }),
          ),
        ),
      ).pipe(Effect.orDie),
    );
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(refused.failure.reason).toBe("harness_not_ready");
      expect(refused.failure.detail).toContain("'alpha'");
      expect(refused.failure.detail).toContain("'beta'");
      // No attempt started, so nothing is pinned: the sentence about pinning is left out
      // (goal port P6, P5 review F6/Q1).
      expect(refused.failure.detail).not.toContain("is pinned to the instance");
    }
    expect(recorder.created).toEqual([]);
    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("a Resume of an attempt whose worker names an instance this server does not configure says the attempt is pinned (goal port P6, Q1)", async () => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, held } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
    );
    await ready;

    const refused = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha-target", "probe it");
        const first = yield* supervisor.start({
          ...input,
          instanceId: "alpha",
        });
        yield* supervisor.stop(first.attemptId);
        // The goal's default worker now names an instance this server does not configure.
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, "alpha-target", (store) =>
            Effect.gen(function* () {
              const intent = yield* store.intent(input.intentId);
              const goalId = intent?.goalId ?? "";
              const settings = yield* store.goalSettings(goalId);
              yield* store.saveGoalSettings(
                goalId,
                {
                  ...settings.settings,
                  defaultWorker: {
                    ...settings.settings.defaultWorker,
                    pill: { harness: "nonesuch", model: null, thinking: null },
                  },
                },
                settings.version,
              );
            }),
          ),
        );
        return yield* Effect.result(
          supervisor.resume({
            targetId: "alpha-target",
            intentId: input.intentId,
            fromAttemptId: first.attemptId,
            workerIndex: 0,
            workspace: input.workspace,
            title: input.title,
          }),
        );
      }).pipe(Effect.orDie),
    );
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(refused.failure.reason).toBe("harness_not_ready");
      expect(refused.failure.detail).toContain("'nonesuch'");
      expect(refused.failure.detail).toContain(
        "An attempt is pinned to the instance it started on",
      );
    }
    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  /**
   * A suggestion is advice. These four are the whole of decision 13: an explicit pick
   * wins and is refused if it is dead, a suggestion is used if it is alive, and a dead
   * suggestion falls back **and says so**.
   */
  const suggested = (
    suggestion: { instanceId: string; model?: string },
    betaBroken?: string,
  ) => {
    const recorder = emptyRecorder();
    const routed: Routed = { prompted: [] };
    const { scriptFor, release } = scripts({
      narration: [],
      stream: "open",
      status: "succeeded",
    });
    const built = twoInstanceWorld(
      scriptFor,
      recorder,
      routed,
      betaBroken === undefined ? undefined : { betaBroken },
    );
    const input = (task: string) =>
      draft(built.root, "alpha-target", task, {
        suggestedInstanceId: suggestion.instanceId,
        ...(suggestion.model === undefined
          ? {}
          : { suggestedModel: suggestion.model }),
      });
    return { ...built, routed, recorder, release, input };
  };

  const intentOf = (intentId: string) =>
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, "alpha-target", (store) =>
        store.intent(intentId),
      ),
    );

  test("a suggestion that can be honoured is, and nothing is reported as a fallback", async () => {
    const { runtime, ready, routed, input, release } = suggested({
      instanceId: "beta",
      model: "beta/other",
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const run = yield* supervisor.start(yield* input("probe it"));
        yield* release(run.harnessSessionId);
        return run;
      }).pipe(Effect.orDie),
    );

    expect(started.instanceId).toBe("beta");
    expect(started.instanceFallback).toBeNull();
    // The suggested model reached the harness: the suggestion is used, not only stored.
    expect(routed.prompted).toEqual([
      { instanceId: "beta", model: "beta/other" },
    ]);
    await runtime.dispose();
  });

  /*
   * Goal port P6: an intent's suggestion is what its goal-default worker runs on — the more
   * specific choice — and so it is resolved by name like any pill (D3/D4): a suggested
   * instance that is down refuses the run, naming it, where main used to fall back.
   */
  test("a suggestion naming a dead instance is refused naming it, and never moved to the default (goal port P6, D3/D4)", async () => {
    const { runtime, ready, routed, recorder, input } = suggested(
      { instanceId: "beta", model: "beta/other" },
      "beta would not start: no such binary",
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const draftInput = yield* input("probe it");
        const refused = yield* Effect.result(supervisor.start(draftInput));
        return { refused, intent: yield* intentOf(draftInput.intentId) };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    if (observed.refused._tag === "Failure") {
      expect(observed.refused.failure.reason).toBe("harness_not_ready");
      expect(observed.refused.failure.detail).toContain("no such binary");
    }
    expect(routed.prompted).toEqual([]);
    expect(recorder.created).toEqual([]);
    // The suggestion stays on the intent, which stays open.
    expect(observed.intent?.suggestion.instanceId).toBe("beta");
    expect(observed.intent?.status).toBe("open");
    await runtime.dispose();
  });

  test("an intent's own suggestion wins over its goal's default worker naming another instance (goal port P6)", async () => {
    const { runtime, ready, routed, input, release } = suggested({
      instanceId: "beta",
      model: "beta/other",
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const draftInput = yield* input("probe it");
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, "alpha-target", (store) =>
            Effect.gen(function* () {
              const intent = yield* store.intent(draftInput.intentId);
              const goalId = intent?.goalId ?? "";
              const settings = yield* store.goalSettings(goalId);
              yield* store.saveGoalSettings(
                goalId,
                {
                  ...settings.settings,
                  defaultWorker: {
                    ...settings.settings.defaultWorker,
                    pill: {
                      harness: "alpha",
                      model: "alpha/default",
                      thinking: null,
                    },
                  },
                },
                settings.version,
              );
            }),
          ),
        );
        const run = yield* supervisor.start(draftInput);
        yield* release(run.harnessSessionId);
        return run;
      }).pipe(Effect.orDie),
    );

    expect(started.instanceId).toBe("beta");
    expect(started.instanceFallback).toBeNull();
    expect(routed.prompted).toEqual([
      { instanceId: "beta", model: "beta/other" },
    ]);
    await runtime.dispose();
  });

  test("an operator's explicit pick wins over a suggestion, and never falls back", async () => {
    const { runtime, ready, routed, input, release } = suggested({
      instanceId: "beta",
      model: "beta/other",
    });
    await ready;

    const started = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const run = yield* supervisor.start({
          ...(yield* input("probe it")),
          instanceId: "alpha",
        });
        yield* release(run.harnessSessionId);
        return run;
      }).pipe(Effect.orDie),
    );

    expect(started.instanceId).toBe("alpha");
    expect(started.instanceFallback).toBeNull();
    // The suggestion's model is for beta and is not applied to an instance it was not
    // suggested for.
    expect(routed.prompted).toEqual([
      { instanceId: "alpha", model: "alpha/default" },
    ]);
    await runtime.dispose();
  });

  test("an explicit pick that is dead is refused harness_not_ready, even beside a live suggestion, and the intent stays open", async () => {
    const { runtime, ready, recorder, input } = suggested(
      { instanceId: "alpha" },
      "beta would not start: no such binary",
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const draftInput = yield* input("probe it");
        const refused = yield* Effect.result(
          supervisor.start({ ...draftInput, instanceId: "beta" }),
        );
        return { refused, intent: yield* intentOf(draftInput.intentId) };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    if (observed.refused._tag === "Failure") {
      expect(observed.refused.failure.reason).toBe("harness_not_ready");
    }
    // Not substituted: nothing ran anywhere, and the intent can be run again.
    expect(recorder.created).toEqual([]);
    expect(observed.intent?.status).toBe("open");
    expect(observed.intent?.claimedByAttemptId).toBeNull();
    expect(observed.intent?.attemptCount).toBe(0);
    await runtime.dispose();
  });
});

/* ── Settlement keeps no transcript ──────────────────────────────────────────── */

/**
 * A settled attempt leaves its row and its events, and **asks the harness for no copy of
 * the conversation**.
 *
 * bit reads an agent's history from the harness when someone looks, and accepts losing it
 * when the harness purges it. Settlement used to fetch the harness's message log and write
 * it into the target's `evidence/` directory; asking for that log at settlement is the
 * first step of keeping a copy again, so it is what is pinned. (Whether a *file* appears
 * is `http/browserApi.test.ts`'s side: an old transcript file is not read.)
 *
 * The scripted `messages` never answers, so a settlement that still waited on it would also
 * hang this test rather than merely fail it.
 */
describe("settlement keeps no transcript", () => {
  const settledWorld = (messages: AgentHarness["Service"]["messages"]) => {
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const credentials = McpCredentials.layer;
    const recorder = emptyRecorder();
    const { scriptFor, release } = scripts({
      narration: [narration("session.text.delta", 1)],
      stream: "open",
      status: "succeeded",
    });
    const harness = Layer.succeed(
      AgentHarness,
      AgentHarness.of({ ...fakeHarnessShape(scriptFor, recorder), messages }),
    );
    const layer = Layer.mergeAll(
      fleet,
      stores,
      credentials,
      RunSupervisor.layerWith({ askTimeout: "100 millis" }).pipe(
        Layer.provide(HarnessResolver.single),
        Layer.provide(harness),
        Layer.provide(stores),
        Layer.provide(credentials),
        Layer.provide(RunNarrations.layer),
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
          targetId: "alpha",
          name: "alpha",
          scopeNote: "the local fixture only",
        });
        yield* registry.migrateFleet();
        yield* seedEveryTargetsTestAgents;
      }).pipe(Effect.orDie),
    );
    return { root, runtime, ready, release };
  };

  test("a settled attempt is settled, and the harness is never asked for its message log", async () => {
    const asked: string[] = [];
    const { root, runtime, ready, release } = settledWorld((sessionId) =>
      Effect.suspend(() => {
        asked.push(sessionId);
        return Effect.never;
      }),
    );
    await ready;

    await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const run = yield* supervisor.start(
          yield* draft(root, "alpha", "probe it"),
        );
        yield* release(run.harnessSessionId);
        // `stop` awaits the finalizer, so when this returns settlement has finished.
        yield* Effect.result(supervisor.stop(run.attemptId));
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();

    expect(asked).toEqual([]);

    // The durable record is exactly what it was: the row and its two events.
    const rows = readAfterShutdown(root, "alpha");
    expect(rows.attempts[0]?.status).toBe("succeeded");
    expect(rows.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "attempt.settled",
    ]);
  });
});

/**
 * What a run carries *of* its model, and what it refuses to carry.
 *
 * The rules themselves are `@bit/contracts`'s `modelOption.ts` and are shared with the
 * picker; what is checked here is the half only the server can be wrong about — that the
 * supervisor resolves against **this process's** catalogue rather than trusting the
 * caller, and that what survives reaches `createSession` and nothing else does.
 *
 * The scripted harness's `scripted/model` reports one `select` descriptor, `effort`, with
 * `default`/`low`/`high`; `scripted/other` reports none. That asymmetry is the fixture:
 * every case below is a selection meeting one of those two models.
 */
describe("the model options a run is dispatched with", () => {
  const dispatched = async (
    modelOptions: readonly ModelOptionSelection[],
    model?: string,
  ) => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        yield* supervisor.start({
          ...(yield* draft(root, "alpha", "probe it")),
          ...(model === undefined ? {} : { model }),
          modelOptions,
        });
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();
    return recorder.sessionOptions[0];
  };

  test("a choice the model offers reaches the harness", async () => {
    expect(await dispatched([{ id: "effort", value: "low" }])).toEqual([
      { id: "effort", value: "low" },
    ]);
  });

  test("a worker's session runs with full permissions (slice 6b)", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const asked: string[] = [];
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder, {
      skills: BitSkills.of({
        ensure: Effect.succeed([]),
        forRole: (role) =>
          Effect.sync(() => {
            asked.push(role);
            return [
              {
                name: `for-${role}`,
                pluginDir: `/skills/for-${role}`,
                skillDir: `/skills/for-${role}/skills/for-${role}`,
              },
            ];
          }),
      }),
    });
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        yield* supervisor.start(yield* draft(root, "alpha", "probe it"));
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();
    expect(recorder.sessionPermissions).toEqual([sessionPermissions("worker")]);
    // And is handed the worker role's skills (thin briefing 9).
    expect(asked).toEqual(["worker"]);
    expect(recorder.skills).toEqual([["for-worker"]]);
  });

  test("nothing chosen is absent rather than empty", async () => {
    // The distinction the contract insists on: a harness handed nothing applies its own
    // default and stays free to change it, and `[]` would have claimed an opinion.
    expect(await dispatched([])).toBeUndefined();
  });

  test("an option this model does not offer is dropped, not forwarded", async () => {
    // `scripted/other` reports no descriptors at all, so there is nothing for the
    // selection to resolve against. This is the ordinary case after a harness restart
    // changes a catalogue, not a client error, so the run proceeds without it.
    expect(
      await dispatched([{ id: "effort", value: "low" }], "scripted/other"),
    ).toBeUndefined();
  });

  test("an option no descriptor matches is dropped even on a model with options", async () => {
    expect(
      await dispatched([
        { id: "effort", value: "high" },
        { id: "madeUp", value: "yes" },
      ]),
    ).toEqual([{ id: "effort", value: "high" }]);
  });

  test("a value outside the choices falls back to the descriptor's default", async () => {
    // Not refused and not passed through: the caller did set this option, so it is still
    // dispatched — at the value the descriptor says it falls back to. The harness client
    // is what turns that default into "send nothing" at the edge.
    expect(await dispatched([{ id: "effort", value: "ludicrous" }])).toEqual([
      { id: "effort", value: "default" },
    ]);
  });

  test("what was dispatched is what the attempt row records", async () => {
    // The loop closed: the row an operator reads afterwards says what the run carried,
    // resolved against this process's catalogue rather than copied from the request. A
    // row is the only place this is answerable once the process is gone.
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        yield* supervisor.start({
          ...(yield* draft(root, "alpha", "probe it")),
          modelOptions: [
            { id: "effort", value: "high" },
            // Dropped on the way, and so absent from the row too: what is recorded is
            // what ran, never what was asked for.
            { id: "madeUp", value: "yes" },
          ],
        });
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();

    const rows = readAfterShutdown(root, "alpha");
    expect(rows.attempts[0]?.model_options).toBe(
      '[{"id":"effort","value":"high"}]',
    );
  });

  test("a run that chose nothing records nothing, rather than a default", async () => {
    // `NULL`, not the descriptor's default: a row reading `effort: default` would be a
    // fabricated answer, and it would also be indistinguishable from an operator who
    // pinned that value on purpose.
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;
    await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        yield* supervisor.start(yield* draft(root, "alpha", "probe it"));
      }).pipe(Effect.orDie),
    );
    await runtime.dispose();

    expect(
      readAfterShutdown(root, "alpha").attempts[0]?.model_options,
    ).toBeNull();
  });

  test("a model this server's catalogue does not list offers nothing", async () => {
    // An operator may name a model the catalogue has never heard of — whether it runs is
    // the harness's answer — but nothing is known about what it offers, so a selection
    // for it cannot be resolved and is not guessed at.
    expect(
      await dispatched([{ id: "effort", value: "low" }], "scripted/unlisted"),
    ).toBeUndefined();
  });
});

/* ── Choosing the harness, on its own ────────────────────────────────────────── */

describe("which harness, model and options a run gets", () => {
  const instanceOf = (id: string): HarnessInstance => ({
    ...STUB_INSTANCE,
    instanceId: defaultInstanceIdForDriver(DriverKind.make(id)),
    driver: DriverKind.make(id),
    displayName: id,
    defaultModel: `${id}/default`,
    models: [{ id: `${id}/default` }],
  });
  const harnessOf = (id: string) => {
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    return AgentHarness.of({
      ...fakeHarnessShape(scriptFor, emptyRecorder()),
      instance: instanceOf(id),
    });
  };
  const resolver = (deadBeta = false) =>
    HarnessResolver.fromEntries([
      { instance: instanceOf("alpha"), harness: harnessOf("alpha") },
      deadBeta
        ? {
            instance: instanceOf("beta"),
            harness: undefined,
            reason: "beta is down",
          }
        : { instance: instanceOf("beta"), harness: harnessOf("beta") },
    ]);
  const idOf = (chosen: { resolved: { instance: { instanceId: string } } }) =>
    String(chosen.resolved.instance.instanceId);
  const none = { instanceId: null, model: null, modelOptions: null };
  const run = (
    explicit: Parameters<typeof chooseHarness>[1],
    suggestion: Parameters<typeof chooseHarness>[2],
    deadBeta = false,
  ) =>
    Effect.runPromise(chooseHarness(resolver(deadBeta), explicit, suggestion));

  test("explicit, then suggestion, then default", async () => {
    expect(idOf(await run({}, none))).toBe("alpha");
    expect(idOf(await run({}, { ...none, instanceId: "beta" }))).toBe("beta");
    expect(
      idOf(await run({ instanceId: "alpha" }, { ...none, instanceId: "beta" })),
    ).toBe("alpha");
  });

  test("a dead suggestion falls back with a reason; a dead explicit pick fails", async () => {
    const chosen = await run({}, { ...none, instanceId: "beta" }, true);
    expect(idOf(chosen)).toBe("alpha");
    expect(chosen.fallback?.requested).toBe("beta");
    expect(chosen.fallback?.reason).toContain("beta is down");

    const refused = await Effect.runPromise(
      Effect.result(
        chooseHarness(resolver(true), { instanceId: "beta" }, none),
      ),
    );
    expect(refused._tag).toBe("Failure");
  });

  test("a suggestion's model and options apply only where they were suggested", async () => {
    const suggestion = {
      instanceId: "beta",
      model: "beta/default",
      modelOptions: [{ id: "effort", value: "high" }],
    };
    // On the instance it was suggested for: used.
    const used = await run({}, suggestion);
    expect(used.model).toBe("beta/default");
    expect(used.modelOptions).toEqual([{ id: "effort", value: "high" }]);
    // The instance fell away: neither carries over.
    const fellBack = await run({}, suggestion, true);
    expect(fellBack.model).toBeUndefined();
    expect(fellBack.modelOptions).toBeUndefined();
    // The operator chose another instance: neither applies.
    const elsewhere = await run({ instanceId: "alpha" }, suggestion);
    expect(elsewhere.model).toBeUndefined();
    expect(elsewhere.modelOptions).toBeUndefined();
    // The operator chose another model on the right instance: the options were for the
    // model that was suggested, so they are dropped with it.
    const otherModel = await run(
      { instanceId: "beta", model: "beta/other" },
      suggestion,
    );
    expect(otherModel.model).toBe("beta/other");
    expect(otherModel.modelOptions).toBeUndefined();
    // And the operator's explicit options beat the suggestion's.
    const explicit = await run(
      { modelOptions: [{ id: "effort", value: "low" }] },
      suggestion,
    );
    expect(explicit.modelOptions).toEqual([{ id: "effort", value: "low" }]);
  });
});

/* ── Running an intent that already exists ───────────────────────────────────── */

describe("running an existing intent", () => {
  const quiet = () =>
    scripts({ narration: [], stream: "open", status: "succeeded" });

  /** Counts straight off the target's file: goals, intents, attempts. */
  const countsOf = (targetId: string) =>
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, targetId, (store) => store.counts()),
    );
  const intentIn = (targetId: string, intentId: string) =>
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, targetId, (store) => store.intent(intentId)),
    );

  test("mints nothing: the attempt is the only new row, and the intent is claimed by it", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "does login rate-limit?");
        const before = yield* countsOf("alpha");
        const run = yield* supervisor.start(input);
        return {
          input,
          before,
          after: yield* countsOf("alpha"),
          run,
          intent: yield* intentIn("alpha", input.intentId),
          briefing: yield* briefingOf(run.attemptId),
        };
      }).pipe(Effect.orDie),
    );

    // Exactly one new row, and it is the attempt. A run that minted a goal or an intent
    // would move one of the other two.
    expect(observed.after.goals).toBe(observed.before.goals);
    expect(observed.after.intents).toBe(observed.before.intents);
    expect(observed.after.attempts).toBe(observed.before.attempts + 1);
    // The run is against the intent it was given, and its prompt is that intent's question.
    expect(observed.run.intentId).toBe(observed.input.intentId);
    // Its first message is the trigger; the brief is its task (goal port slice F).
    expect([...recorder.prompts]).toEqual([
      `${observed.run.harnessSessionId}:${taskReadyMessage("worker-attempt")}`,
    ]);
    // With where it works (goal port W1): its own folder inside the target's.
    expect(observed.briefing).toBe(
      workerBriefText(WORKER_BRIEF, {
        question: "does login rate-limit?",
        folders: {
          own: join(
            observed.input.workspace,
            "attempts",
            observed.run.attemptId,
          ),
          shared: observed.input.workspace,
        },
      }),
    );
    expect(observed.briefing).toContain(
      `- Your own folder, your working directory: ${join(observed.input.workspace, "attempts", observed.run.attemptId)}`,
    );
    // Held by the attempt that is running it, and counted.
    expect(observed.intent?.status).toBe("claimed");
    expect(observed.intent?.claimedByAttemptId).toBe(observed.run.attemptId);
    expect(observed.intent?.attemptCount).toBe(1);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("a worker is told the authorized scope, above its question", async () => {
    /*
     * The first of the two reasons this work exists: the agent is never told what it is
     * authorized to test. A worker gets `claim.question` and nothing else — no preamble,
     * no briefing — so until now any boundary it respected was one it inferred from the
     * objective's prose.
     *
     * The test above this one asserts the other half, and the two belong together: with
     * nothing in scope the prompt is the question verbatim, so every target that existed
     * before migration `0022` is unaffected.
     */
    const recorder = emptyRecorder();
    const { scriptFor, held } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "does login rate-limit?");
        // Authored before the run starts: the block is a point-in-time copy taken when
        // the prompt is fixed, so a scope written afterwards reaches the next attempt.
        yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, "alpha", (store) =>
            Effect.gen(function* () {
              const host = {
                callerScope: operatorScope("alpha"),
                targetId: "alpha",
              };
              yield* store.addScopeEntry(host, {
                effect: "in",
                kind: "subtree",
                value: "acme.test",
                source: "operator",
              });
              yield* store.addScopeEntry(host, {
                effect: "in",
                kind: "cidr",
                value: "203.0.113.0/24",
                source: "operator",
              });
              yield* store.addScopeEntry(host, {
                effect: "out",
                kind: "host",
                value: "blog.acme.test",
                source: "operator",
              });
            }),
          ),
        ).pipe(Effect.orDie);
        const run = yield* supervisor.start(input);
        return { run, briefing: yield* briefingOf(run.attemptId) };
      }).pipe(Effect.orDie),
    );

    expect(recorder.prompts).toHaveLength(1);
    // The worker's persona is its system prompt (goal port slice F); the scope block is in
    // its task's briefing, first, with every item spelling out its reach.
    expect(
      (recorder.systemPrompts[0] ?? "").startsWith("You are a worker of bit"),
    ).toBe(true);
    const prompt = observed.briefing;
    expect(
      prompt.startsWith("[Authorized testing scope — highest priority]"),
    ).toBe(true);
    expect(prompt).toContain("acme.test and every subdomain");
    expect(prompt).toContain("203.0.113.0/24 (every address in the block)");
    expect(prompt).toContain("blog.acme.test (that host only)");
    // The worker's variant: it *can* record an asset, so it is told to.
    expect(prompt).toContain("Record it with record_asset and move on");
    expect(prompt).toContain("does not grant authorization");

    // And the question is still there, after the block, unaltered. The block is a frame
    // around the question rather than a replacement for it.
    expect(prompt.endsWith("does login rate-limit?")).toBe(true);
    // Between them, the data rule the worker attempt brief adds (goal-loop slice 3).
    expect(prompt).toContain(WORKER_DATA_RULE);
    expect(prompt.indexOf(WORKER_DATA_RULE)).toBeGreaterThan(
      prompt.indexOf("does not grant authorization"),
    );

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("a second run of a claimed intent is refused, naming the attempt holding it", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held, release } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "probe it");
        const first = yield* supervisor.start(input);
        const second = yield* Effect.result(supervisor.start(input));
        yield* release(first.harnessSessionId);
        yield* settled(supervisor, first.attemptId);
        return {
          first,
          second,
          settledIntent: yield* intentIn("alpha", input.intentId),
          counts: yield* countsOf("alpha"),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.second._tag).toBe("Failure");
    if (observed.second._tag === "Failure") {
      expect(observed.second.failure.reason).toBe("intent_not_open");
      expect(observed.second.failure.detail).toContain(
        observed.first.attemptId,
      );
    }
    // The refused one wrote no attempt, and the first run's settlement gave the intent
    // back: it succeeded having recorded nothing, which is an absence of evidence and so
    // returns the intent to `open` rather than answering it.
    expect(observed.counts.attempts).toBe(1);
    expect(observed.settledIntent?.status).toBe("open");
    expect(observed.settledIntent?.claimedByAttemptId).toBeNull();

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("two starts of one intent racing: exactly one wins, and the loser names it", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const results = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "probe it");
        return yield* Effect.all(
          [
            Effect.result(supervisor.start(input)),
            Effect.result(supervisor.start(input)),
          ],
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.orDie),
    );

    const wins = results.filter((result) => result._tag === "Success");
    const losses = results.filter((result) => result._tag === "Failure");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    const winner = wins[0];
    const loser = losses[0];
    if (winner?._tag === "Success" && loser?._tag === "Failure") {
      expect(loser.failure.reason).toBe("intent_not_open");
      expect(loser.failure.detail).toContain(winner.success.attemptId);
    }
    // One session, one prompt: the loser never reached a harness.
    expect(recorder.created).toHaveLength(1);
    expect(recorder.prompts).toHaveLength(1);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("a stopped run gives its intent back, `open`", async () => {
    const recorder = emptyRecorder();
    const { scriptFor, held } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const intent = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const input = yield* draft(root, "alpha", "probe it");
        const run = yield* supervisor.start(input);
        yield* supervisor.stop(run.attemptId);
        return yield* intentIn("alpha", input.intentId);
      }).pipe(Effect.orDie),
    );

    // `interrupted` never produces `answered`.
    expect(intent?.status).toBe("open");
    expect(intent?.claimedByAttemptId).toBeNull();
    expect(intent?.attemptCount).toBe(1);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });

  test("an intent whose goal has ended is refused by name, and stays open", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = quiet();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder);
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const stores = yield* TargetStores;
        const input = yield* draft(root, "alpha", "probe it");
        const before = yield* intentIn("alpha", input.intentId);
        yield* withTargetStore(stores, "alpha", (store) =>
          store.endGoal(
            { callerScope: "alpha/operator", targetId: "alpha" },
            {
              operationId: "op-end",
              goalId: before?.goalId ?? "",
              status: "ended",
              endedBy: "operator",
              reason: "out of scope",
            },
          ),
        );
        const refused = yield* Effect.result(supervisor.start(input));
        return {
          refused,
          intent: yield* intentIn("alpha", input.intentId),
          counts: yield* countsOf("alpha"),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.refused._tag).toBe("Failure");
    if (observed.refused._tag === "Failure") {
      expect(observed.refused.failure.reason).toBe("goal_not_active");
      // Names the status, so the operator reads why.
      expect(observed.refused.failure.detail).toContain("is ended");
    }
    expect(observed.intent?.status).toBe("open");
    expect(observed.counts.attempts).toBe(0);
    expect(recorder.created).toEqual([]);
  });

  test("an intent that does not exist, or is another target's, is refused by name", async () => {
    const recorder = emptyRecorder();
    const { scriptFor } = quiet();
    const { root, runtime, ready } = world(
      ["alpha", "beta"],
      scriptFor,
      recorder,
    );
    await ready;

    const observed = await runtime.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* RunSupervisor;
        const alphas = yield* draft(root, "alpha", "probe it");
        const betas = yield* draft(root, "beta", "probe it");
        return {
          missing: yield* Effect.result(
            supervisor.start({ ...alphas, intentId: "int_nonesuch" }),
          ),
          // Alpha's intent id, presented against beta's target: beta's file does not hold
          // it, so it is not found there. A target's file is the boundary.
          crossed: yield* Effect.result(
            supervisor.start({ ...betas, intentId: alphas.intentId }),
          ),
        };
      }).pipe(Effect.orDie),
    );

    expect(observed.missing._tag).toBe("Failure");
    if (observed.missing._tag === "Failure") {
      expect(observed.missing.failure.reason).toBe("intent_not_found");
    }
    expect(observed.crossed._tag).toBe("Failure");
    if (observed.crossed._tag === "Failure") {
      expect(observed.crossed.failure.reason).toBe("intent_not_found");
    }
    expect(recorder.created).toEqual([]);
    await runtime.dispose();
  });

  test("a start held for the worker endpoints holds no claim, so the startup sweep has nothing of its live work to take", async () => {
    // `main.ts` runs the orphan sweep and only then publishes the endpoints. The sweep cannot
    // tell a live start's claim from an orphan, so the guarantee is that a start waiting for
    // the endpoints has not claimed anything yet. Parked here exactly where it parks at boot.
    const recorder = emptyRecorder();
    const { scriptFor, held } = quiet();
    const pending = WorkerEndpoints.pending();
    const { root, runtime, ready } = world(["alpha"], scriptFor, recorder, {
      endpoints: pending.layer,
    });
    await ready;

    const input = await runtime.runPromise(
      draft(root, "alpha", "probe it").pipe(Effect.orDie),
    );
    // The request arrives while the sweep is still walking the fleet.
    const starting = runtime.runPromise(
      Effect.flatMap(RunSupervisor, (supervisor) => supervisor.start(input)),
    );
    // Long enough for a start that was going to claim to have claimed.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const during = await runtime.runPromise(
      Effect.gen(function* () {
        const before = yield* intentIn("alpha", input.intentId);
        // The sweep, exactly as `main.ts` runs it.
        const swept = yield* Effect.flatMap(TargetStores, (stores) =>
          withTargetStore(stores, "alpha", (store) =>
            store.releaseOrphanedClaims(),
          ),
        );
        return {
          before,
          swept,
          after: yield* intentIn("alpha", input.intentId),
          counts: yield* countsOf("alpha"),
        };
      }).pipe(Effect.orDie),
    );
    // The start is parked, and it has taken nothing: no claim, no attempt.
    expect(during.before?.status).toBe("open");
    expect(during.before?.claimedByAttemptId).toBeNull();
    expect(during.counts.attempts).toBe(0);
    // So the sweep found nothing, and the intent is untouched.
    expect(during.swept).toEqual([]);
    expect(during.after).toEqual(during.before);

    // Published after the sweep, as `main.ts` does: the start proceeds and owns its claim.
    await Effect.runPromise(
      pending.publish({
        mcp: "http://127.0.0.1:9/api/v1/mcp",
        plannerMcp: "http://127.0.0.1:9/api/v1/planner/mcp",
        fallbackMcp: "http://127.0.0.1:9/api/v1/fallback/mcp",
        evaluatorMcp: "http://127.0.0.1:9/api/v1/evaluator/mcp",
        workerEvaluatorMcp: "http://127.0.0.1:9/api/v1/worker-evaluator/mcp",
        challengerMcp: "http://127.0.0.1:9/api/v1/challenger/mcp",
        butlerMcp: "http://127.0.0.1:9/api/v1/butler/mcp",
        triagerMcp: "http://127.0.0.1:9/api/v1/triager/mcp",
        reviewerMcp: "http://127.0.0.1:9/api/v1/reviewer/mcp",
        goalMcp: "http://127.0.0.1:9/api/v1/goal/mcp",
        importerMcp: "http://127.0.0.1:9/api/v1/importer/mcp",
      }),
    );
    const started = await starting;
    const afterStart = await runtime.runPromise(
      intentIn("alpha", input.intentId).pipe(Effect.orDie),
    );
    expect(afterStart?.status).toBe("claimed");
    expect(afterStart?.claimedByAttemptId).toBe(started.attemptId);

    await runtime.runPromise(releaseAll(held));
    await runtime.dispose();
  });
});

/*
 * er fix 1, M3: a worker start the harness refuses — its session will not open, or will
 * not take the opening message (an expired key on Pi refuses there) — reaches the error
 * reporter, with the refusal, tagged as the harness's. A stop is not reported.
 */
describe("a worker start the harness refuses is reported (er fix 1, M3)", () => {
  const refusingWorld = (
    refuse: "open" | "prompt",
    loggers: Layer.Layer<never>,
  ) => {
    const recorder = emptyRecorder();
    const { scriptFor } = scripts({
      narration: [],
      stream: "open",
      status: undefined,
    });
    const root = newRoot();
    const fleet = FleetStore.layer(fleetRootsAt(root));
    const stores = TargetStores.layer.pipe(Layer.provide(fleet));
    const expired = (operation: string) =>
      transport(operation, "the provider refused the key (expired)");
    const refusing = Layer.succeed(
      AgentHarness,
      AgentHarness.of({
        ...fakeHarnessShape(scriptFor, recorder),
        ...(refuse === "open"
          ? { createSession: () => Effect.fail(expired("session.create")) }
          : { prompt: () => Effect.fail(expired("session.prompt")) }),
      }),
    );
    const credentials = McpCredentials.layer;
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        fleet,
        stores,
        credentials,
        RunSupervisor.layer.pipe(
          Layer.provide(HarnessResolver.single),
          Layer.provide(refusing),
          Layer.provide(stores),
          Layer.provide(credentials),
          Layer.provide(RunNarrations.layer),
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
      ).pipe(Layer.provideMerge(loggers)),
    );
    return { root, runtime };
  };

  for (const refuse of ["open", "prompt"] as const) {
    test(`refused at ${refuse}: one warning, tagged source: harness and the instance, with the refusal`, async () => {
      const probe = await reportingProbe();
      const { root, runtime } = refusingWorld(refuse, probe.layer);
      try {
        await runtime.runPromise(
          Effect.gen(function* () {
            const registry = yield* FleetStore;
            yield* registry.register({
              targetId: "alpha",
              name: "alpha",
              scopeNote: "",
            });
            yield* registry.migrateFleet();
            yield* seedEveryTargetsTestAgents;
          }).pipe(Effect.orDie),
        );
        const refusal = await runtime.runPromise(
          Effect.gen(function* () {
            const supervisor = yield* RunSupervisor;
            const refused = yield* Effect.result(
              supervisor.start(yield* draft(root, "alpha", "probe it")),
            );
            yield* waitFor(
              supervisor.running,
              (running) => running.length === 0,
            );
            return refused;
          }).pipe(Effect.orDie),
        );
        expect(refusal._tag).toBe("Failure");
        const events = await probe.events();
        expect(events).toHaveLength(1);
        expect(events[0]?.["level"]).toBe("warning");
        expect(events[0]?.["tags"]).toMatchObject({
          source: "harness",
          instance: STUB_INSTANCE.instanceId,
        });
        expect(JSON.stringify(events[0])).toContain(
          "the provider refused the key",
        );
      } finally {
        await runtime.dispose();
        await probe.close();
      }
    });
  }
});
