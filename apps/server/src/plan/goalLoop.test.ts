/**
 * The goal loop's timing and its harness boundary (goal-loop slice 6c, goal port B1), on the
 * test clock with the supervisors, the opener and the store replaced by recorders: what
 * starts, when, and what never does.
 *
 * - Rounds: the heartbeat, an intent's outcome, coalescing, a trigger held through a running
 *   round and run once after it, nothing while paused or ended, the heartbeat re-armed from
 *   a round's end and from a restart, a round the main agent's instance cannot run refused,
 *   recorded once and retried on the next check — never in a loop.
 * - Dispatch: never past "Run at most", a claimed intent (a handoff summary in progress)
 *   counts, only dispatchable intents start, oldest first, two racing checks never start
 *   two, a refused start recorded once and retried on the next check, nothing before
 *   `begin` (the startup sweep).
 * - The target's "Run at most (whole target)" (goal port W1): held across goals, oldest first
 *   across them, a run's end re-checks every goal of the target (B1 review L2), a start the
 *   target filled meanwhile ends the check unrecorded, checks in fibers of their own that
 *   neither a heartbeat's round nor a slow start can cut or hold up (B1 review L3), and a
 *   check asked for while one runs makes it run again.
 */
import { describe, expect, test } from "bun:test";

import {
  PlanRefused,
  RunRefused,
  type PlanRoundStarted,
  type RunStarted,
} from "@bit/contracts";
import { Deferred, Effect, Layer, PubSub, type Scope } from "effect";
import { TestClock } from "effect/testing";

import { FleetStore } from "../persistence/fleet";
import { inRunOrder } from "../persistence/goalLoopStore";
import { TargetStores } from "../persistence/targetStores";
import { RunSupervisor, type RunInput } from "../run/supervisor";
import { LoopSignals, type LoopSignal } from "../run/steering";
import { GoalLoop, WAKE_RETRY_MAX_MS, WAKE_RETRY_MS } from "./goalLoop";
import { PlanSupervisor } from "./planSupervisor";
import { RoundOpener, type RoundRequest } from "./roundOpener";
import { YoloMode } from "./yoloMode";
import {
  GoalLoopMonitor,
  type GoalLoopMonitorShape,
} from "../errors/goalLoopMonitor";

const TARGET = "shop";
const HEARTBEAT = 600_000;
const DEBOUNCE = 2_000;

interface FakeIntent {
  readonly intentId: string;
  status: "open" | "claimed" | "proposed" | "rejected" | "closed_by_planner";
  /** Left open by its own chain: waits for the operator's Resume, never for the loop. */
  leftOpenByChain?: boolean;
  /** Held by its goal's pause at this attempt and worker (slice 6d): the loop resumes it. */
  pauseHeld?: { readonly resumeFrom: string; readonly workerIndex: number };
  /** When it was added, across the target's goals; its place in its goal's list if unset. */
  createdAt?: number;
  /** The turn it got in a swap (`intents.turn_at`), when it is not its age. */
  turnAt?: number;
  /**
   * Its worker is parked on a report (findings loop F6c): claimed, nothing of it runs, and
   * it holds no place under "Run at most".
   */
  parked?: boolean;
  /** The verdict bit owes its parked worker: the wake is due. */
  verdictOwed?: "accepted" | "returned" | "dismissed";
}

interface FakeGoal {
  status: "running" | "paused" | "completed_met";
  planAutomatically: boolean;
  maxConcurrent: number;
  intents: FakeIntent[];
  /** The list its planner saved last (round intentorder); absent: none. */
  order?: readonly string[];
  /** In YOLO mode (round yolo1); `due` until a round was opened since it went on. */
  yolo?: "due" | "had_its_round";
}

/** What a start does: run, or be refused with a reason; optionally parked until released. */
type StartScript =
  | { readonly _tag: "run"; readonly gate?: Deferred.Deferred<void> }
  | {
      readonly _tag: "refuse";
      readonly reason: RunRefused["reason"];
      readonly detail: string;
    };

/**
 * One world: a target with goals, and recorders for everything the loop calls. `targetMax` is
 * the target's "Run at most (whole target)" (goal port W1); a world that does not test it
 * leaves it out of the way.
 */
const makeWorld = (
  goals: Record<string, FakeGoal>,
  options: { targetMax?: number } = {},
) => {
  const limit = { maxConcurrent: options.targetMax ?? 20 };
  const opened: RoundRequest[] = [];
  const started: RunInput[] = [];
  /** Every resume the loop asked for (slice 6d), with where from. */
  const resumed: {
    intentId: string;
    fromAttemptId: string;
    workerIndex: number;
  }[] = [];
  const refusals: {
    readonly goalId: string;
    readonly intentId?: string | undefined;
    readonly detail: string;
  }[] = [];
  const running: { roundId: string; goalId: string }[] = [];
  const active: { intentId: string; goalId: string; attemptId: string }[] = [];
  const startScript = new Map<string, StartScript>();
  /** Every wake the loop asked for (F6c), and what each came to when it is not "woken". */
  const woken: string[] = [];
  const wakeScript = new Map<
    string,
    "released" | "no_place" | "waiting" | "not_due"
  >();
  /** Wakes and fresh starts in the order the loop made them. */
  const order: string[] = [];
  /** How many times the loop read the wakes that are due: once per check of the target. */
  const checks = { count: 0 };
  /** Every goal YOLO mode's `checkWaiting` was called for (round yolo1), in order. */
  const checked: string[] = [];
  /** Set: opening a round dies, as a bug in the opener would (the round check fails). */
  let roundDefect = false;
  let roundRefusal:
    { reason: PlanRefused["reason"]; detail: string } | undefined;
  let rounds = 0;
  let attempts = 0;
  /** Set once the layers are built, so the opener can publish what a real round does. */
  const hub: { pubsub?: PubSub.PubSub<LoopSignal> } = {};

  const store = {
    loadGoal: (goalId: string) =>
      Effect.sync(() => {
        const goal = goals[goalId];
        return goal === undefined
          ? undefined
          : { goalId, targetId: TARGET, status: goal.status };
      }),
    goalSettings: (goalId: string) =>
      Effect.sync(() => {
        const goal = goals[goalId];
        return {
          settings: {
            planAutomatically: goal?.planAutomatically ?? false,
            maxConcurrent: goal?.maxConcurrent ?? 1,
          },
        };
      }),
    intentsForGoal: (goalId: string) =>
      Effect.sync(() =>
        (goals[goalId]?.intents ?? []).map((intent) => ({
          intentId: intent.intentId,
          status: intent.status,
        })),
      ),
    dispatchableIntents: (goalId: string) =>
      Effect.sync(() =>
        // The store's own run order over this world's rows.
        inRunOrder(
          (goals[goalId]?.intents ?? [])
            .filter(
              (intent) =>
                intent.status === "open" && intent.leftOpenByChain !== true,
            )
            .map((intent, index) => ({
              intentId: intent.intentId,
              createdAt: intent.createdAt ?? index,
              turnAt: intent.turnAt ?? intent.createdAt ?? index,
              resume:
                intent.pauseHeld === undefined
                  ? undefined
                  : { ...intent.pauseHeld, woundDown: true },
            })),
          goals[goalId]?.order ?? [],
        ),
      ),
    swapTurns: (...swapped: readonly { intentId: string; turnAt: number }[]) =>
      Effect.sync(() => {
        for (const goal of Object.values(goals))
          for (const intent of goal.intents)
            for (const each of swapped)
              if (intent.intentId === each.intentId)
                intent.turnAt = each.turnAt;
      }),
    yoloRoundDue: (goalId: string) =>
      Effect.sync(
        () =>
          goals[goalId]?.yolo === "due" && goals[goalId]?.status === "running",
      ),
    goalsInYolo: Effect.sync(() =>
      Object.entries(goals)
        .filter(([, goal]) => goal.yolo !== undefined)
        .map(([goalId]) => goalId),
    ),
    runningGoals: () =>
      Effect.sync(() =>
        Object.entries(goals)
          .filter(([, goal]) => goal.status === "running")
          .map(([goalId]) => goalId),
      ),
    targetRunLimit: () =>
      Effect.sync(() => ({
        maxConcurrent: limit.maxConcurrent,
        updatedAt: null,
      })),
    claimedIntents: () =>
      Effect.sync(() =>
        Object.entries(goals).flatMap(([goalId, goal]) =>
          goal.intents
            // A parked worker's intent is claimed and counts for no place (F6c).
            .filter(
              (intent) => intent.status === "claimed" && intent.parked !== true,
            )
            .map((intent) => ({ intentId: intent.intentId, goalId })),
        ),
      ),
    wakesDue: () =>
      Effect.sync(() => {
        checks.count += 1;
        return Object.entries(goals).flatMap(([goalId, goal]) =>
          goal.intents.flatMap((intent) =>
            intent.status === "claimed" &&
            intent.parked === true &&
            intent.verdictOwed !== undefined
              ? [
                  {
                    reportId: `rpt-${intent.intentId}`,
                    targetId: TARGET,
                    intentId: intent.intentId,
                    goalId,
                    attemptId: `att-parked-${intent.intentId}`,
                    parkedAttemptId: `att-parked-${intent.intentId}`,
                    verdict: intent.verdictOwed,
                    createdAt: intent.createdAt ?? 0,
                  },
                ]
              : [],
          ),
        );
      }),
    recordLoopRefusal: (input: {
      readonly goalId: string;
      readonly intentId?: string | undefined;
      readonly detail: string;
    }) =>
      Effect.sync(() => {
        refusals.push({
          goalId: input.goalId,
          intentId: input.intentId,
          detail: input.detail,
        });
        return 0;
      }),
  };

  const layer = Layer.mergeAll(
    Layer.succeed(
      TargetStores,
      TargetStores.of({
        open: () => Effect.succeed(store),
      } as unknown as TargetStores["Service"]),
    ),
    Layer.succeed(
      FleetStore,
      FleetStore.of({
        targets: () =>
          Effect.succeed([
            {
              targetId: TARGET,
              name: TARGET,
              scopeNote: "",
              workspacePath: "/work/shop",
              createdAt: 0,
              archivedAt: undefined,
            },
          ]),
        target: () =>
          Effect.succeed({
            targetId: TARGET,
            name: TARGET,
            scopeNote: "",
            workspacePath: "/work/shop",
            createdAt: 0,
            archivedAt: undefined,
          }),
      } as unknown as FleetStore["Service"]),
    ),
    Layer.succeed(
      PlanSupervisor,
      PlanSupervisor.of({
        running: Effect.sync(() =>
          running.map((round) => ({
            roundId: round.roundId,
            targetId: TARGET,
            goalId: round.goalId,
            harnessSessionId: null,
            stage: 1,
            startedAt: 0,
          })),
        ),
      } as unknown as PlanSupervisor["Service"]),
    ),
    Layer.succeed(
      RoundOpener,
      RoundOpener.of({
        open: (request) =>
          Effect.gen(function* () {
            opened.push(request);
            if (roundDefect)
              return yield* Effect.die(new Error("the opener broke"));
            if (roundRefusal !== undefined)
              return yield* new PlanRefused(roundRefusal);
            rounds += 1;
            const roundId = `rnd-${String(rounds)}`;
            running.push({ roundId, goalId: request.goalId });
            const own = goals[request.goalId];
            if (own?.yolo === "due") own.yolo = "had_its_round";
            if (hub.pubsub !== undefined)
              yield* PubSub.publish(hub.pubsub, {
                _tag: "roundStarted",
                targetId: TARGET,
                goalId: request.goalId,
                roundId,
              });
            return {
              roundId,
              targetId: TARGET,
              goalId: request.goalId,
            } as unknown as PlanRoundStarted;
          }),
      }),
    ),
    Layer.succeed(
      YoloMode,
      YoloMode.of({
        checkWaiting: ({ goalId }: { readonly goalId: string }) =>
          Effect.sync(() => {
            checked.push(goalId);
          }),
      } as unknown as YoloMode["Service"]),
    ),
    Layer.succeed(
      RunSupervisor,
      RunSupervisor.of({
        start: (input: RunInput) =>
          Effect.gen(function* () {
            started.push(input);
            order.push(`start:${input.intentId}`);
            const script = startScript.get(input.intentId) ?? {
              _tag: "run" as const,
            };
            if (script._tag === "refuse")
              return yield* new RunRefused({
                reason: script.reason,
                detail: script.detail,
              });
            if (script.gate !== undefined) yield* Deferred.await(script.gate);
            const goalId =
              Object.entries(goals).find(([, goal]) =>
                goal.intents.some(
                  (intent) => intent.intentId === input.intentId,
                ),
              )?.[0] ?? "";
            const intent = goals[goalId]?.intents.find(
              (each) => each.intentId === input.intentId,
            );
            if (intent === undefined || intent.status !== "open")
              return yield* new RunRefused({
                reason: "intent_not_open",
                detail: `intent ${input.intentId} is not open`,
              });
            intent.status = "claimed";
            attempts += 1;
            const attemptId = `att-${String(attempts)}`;
            active.push({ intentId: input.intentId, goalId, attemptId });
            return {
              attemptId,
              targetId: TARGET,
              intentId: input.intentId,
              goalId,
            } as unknown as RunStarted;
          }),
        resume: (input: {
          readonly intentId: string;
          readonly fromAttemptId: string;
          readonly workerIndex: number;
        }) =>
          Effect.sync(() => {
            resumed.push({
              intentId: input.intentId,
              fromAttemptId: input.fromAttemptId,
              workerIndex: input.workerIndex,
            });
            const goalId =
              Object.entries(goals).find(([, goal]) =>
                goal.intents.some(
                  (intent) => intent.intentId === input.intentId,
                ),
              )?.[0] ?? "";
            const intent = goals[goalId]?.intents.find(
              (each) => each.intentId === input.intentId,
            );
            if (intent !== undefined) intent.status = "claimed";
            attempts += 1;
            const attemptId = `att-${String(attempts)}`;
            active.push({ intentId: input.intentId, goalId, attemptId });
            return {
              attemptId,
              targetId: TARGET,
              intentId: input.intentId,
              goalId,
            } as unknown as RunStarted;
          }),
        wake: (input: { readonly intentId: string }) =>
          Effect.sync(() => {
            woken.push(input.intentId);
            order.push(`wake:${input.intentId}`);
            const scripted = wakeScript.get(input.intentId);
            if (scripted !== undefined) return scripted;
            const goalId =
              Object.entries(goals).find(([, goal]) =>
                goal.intents.some(
                  (intent) => intent.intentId === input.intentId,
                ),
              )?.[0] ?? "";
            const intent = goals[goalId]?.intents.find(
              (each) => each.intentId === input.intentId,
            );
            if (intent !== undefined) {
              // The continuing attempt runs: it holds a place, and nothing is owed.
              intent.parked = false;
              delete intent.verdictOwed;
            }
            attempts += 1;
            active.push({
              intentId: input.intentId,
              goalId,
              attemptId: `att-${String(attempts)}`,
            });
            return "woken" as const;
          }),
        active: Effect.sync(() =>
          active.map((run) => ({ ...run, targetId: TARGET })),
        ),
      } as unknown as RunSupervisor["Service"]),
    ),
  );

  return {
    goals,
    limit,
    opened,
    started,
    resumed,
    woken,
    wakeScript,
    checks,
    order,
    checked,
    refusals,
    running,
    active,
    startScript,
    refuseRounds: (
      refusal: { reason: PlanRefused["reason"]; detail: string } | undefined,
    ) => {
      roundRefusal = refusal;
    },
    breakRounds: (broken: boolean) => {
      roundDefect = broken;
    },
    layer,
    hub,
  };
};

type World = ReturnType<typeof makeWorld>;

/** Lets every fiber the last step woke run to its next suspension. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 50; i += 1) yield* Effect.yieldNow;
});

/** Runs a test body over one world, on the test clock, with the loop built (not begun). */
const withLoop = <A>(
  world: World,
  body: (helpers: {
    readonly loop: GoalLoop["Service"];
    readonly signal: (signal: LoopSignal) => Effect.Effect<void>;
    /** A round of the world ends, as the plan supervisor announces it. */
    readonly endRound: (goalId: string) => Effect.Effect<void>;
    readonly advance: (ms: number) => Effect.Effect<void>;
  }) => Effect.Effect<A, unknown, Scope.Scope>,
  /** The `goal-loop` monitor the loop reads; the no-op default when absent. */
  monitor?: GoalLoopMonitorShape,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* LoopSignals;
        world.hub.pubsub = signals.published;
        const loop = yield* GoalLoop;
        const signal = (each: LoopSignal) =>
          Effect.andThen(PubSub.publish(signals.published, each), settle);
        const endRound = (goalId: string) =>
          Effect.gen(function* () {
            const index = world.running.findIndex(
              (round) => round.goalId === goalId,
            );
            const round = world.running[index];
            if (round === undefined) return;
            world.running.splice(index, 1);
            yield* signal({
              _tag: "roundEnded",
              targetId: TARGET,
              goalId,
              roundId: round.roundId,
            });
          });
        const advance = (ms: number) =>
          Effect.andThen(TestClock.adjust(ms), settle);
        return yield* body({ loop, signal, endRound, advance });
      }).pipe(
        Effect.provide(
          GoalLoop.layer({ heartbeatMs: HEARTBEAT, debounceMs: DEBOUNCE }).pipe(
            Layer.provideMerge(LoopSignals.layer),
            Layer.provide(world.layer),
            Layer.provide(
              monitor === undefined
                ? Layer.empty
                : Layer.succeed(GoalLoopMonitor, monitor),
            ),
          ),
        ),
        Effect.provide(TestClock.layer()),
        Effect.orDie,
      ),
    ),
  );

const goal = (over: Partial<FakeGoal> = {}): FakeGoal => ({
  status: "running",
  planAutomatically: true,
  maxConcurrent: 1,
  intents: [],
  ...over,
});

const completed = (goalId: string, intentId: string): LoopSignal => ({
  _tag: "intentCompleted",
  targetId: TARGET,
  goalId,
  intentId,
  outcome: "completed_positive",
});

/* ── Rounds ─────────────────────────────────────────────────────────────────── */

describe("automatic rounds (6c decision 1)", () => {
  test("each heartbeat tick reaches the goal-loop monitor, and a round check that fails marks its window error (er, Task 6)", async () => {
    const world = makeWorld({ g1: goal() });
    const ticks: ("ok" | "error")[] = [];
    const monitor: GoalLoopMonitorShape = {
      recordTick: (result) =>
        Effect.sync(() => {
          ticks.push(result);
        }),
    };
    await withLoop(
      world,
      ({ loop, advance }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          world.breakRounds(true);
          yield* advance(HEARTBEAT + DEBOUNCE);
          expect(world.opened).toHaveLength(1);
          expect(ticks).toEqual(["ok", "error"]);
        }),
      monitor,
    );
  });

  test("the heartbeat starts a round ten minutes after startup, and re-arms from that round's end, not its start", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        yield* advance(HEARTBEAT - 1);
        expect(world.opened).toHaveLength(0);
        yield* advance(1 + DEBOUNCE);
        expect(world.opened.map((each) => each.trigger.startedBy)).toEqual([
          "heartbeat",
        ]);
        // The round runs for twenty minutes: no heartbeat round meanwhile.
        yield* advance(2 * HEARTBEAT);
        expect(world.opened).toHaveLength(1);
        yield* endRound("g1");
        yield* advance(HEARTBEAT - 1);
        expect(world.opened).toHaveLength(1);
        yield* advance(1 + DEBOUNCE);
        expect(world.opened).toHaveLength(2);
      }),
    );
  });

  test("intents completing close together give one round, naming each of them", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal(completed("g1", "int-a"));
        yield* advance(1_000);
        yield* signal(completed("g1", "int-b"));
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        expect(world.opened[0]?.trigger).toEqual({
          startedBy: "intent_completed",
          intentIds: ["int-a", "int-b"],
        });
        yield* advance(DEBOUNCE * 5);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  test("a trigger during a running round starts nothing, then exactly one round after it ends", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        // A round the operator opened with Plan next is running.
        world.running.push({ roundId: "rnd-op", goalId: "g1" });
        yield* signal({
          _tag: "roundStarted",
          targetId: TARGET,
          goalId: "g1",
          roundId: "rnd-op",
        });
        yield* signal(completed("g1", "int-a"));
        yield* advance(DEBOUNCE * 3);
        yield* signal(completed("g1", "int-b"));
        yield* advance(DEBOUNCE * 3);
        expect(world.opened).toHaveLength(0);
        yield* endRound("g1");
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        expect(world.opened[0]?.trigger.intentIds).toEqual(["int-a", "int-b"]);
        yield* advance(DEBOUNCE * 5);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  for (const status of ["paused", "completed_met"] as const) {
    test(`nothing starts while the goal is ${status}: neither the heartbeat nor an outcome, nor any dispatch`, async () => {
      const world = makeWorld({
        g1: goal({
          status,
          intents: [{ intentId: "int-a", status: "open" }],
        }),
      });
      await withLoop(world, ({ loop, signal, advance }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* signal(completed("g1", "int-x"));
          yield* signal({
            _tag: "intentOpened",
            targetId: TARGET,
            goalId: "g1",
            intentId: "int-a",
          });
          yield* advance(3 * HEARTBEAT);
          expect(world.opened).toHaveLength(0);
          expect(world.started).toHaveLength(0);
        }),
      );
    });
  }

  test("a goal paused with its heartbeat armed starts nothing, and a resumed one plans again", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        const g1 = world.goals["g1"];
        if (g1 === undefined) throw new Error("no goal");
        g1.status = "paused";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* advance(2 * HEARTBEAT);
        expect(world.opened).toHaveLength(0);
        g1.status = "running";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* advance(HEARTBEAT + DEBOUNCE);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  test("with Plan automatically off nothing starts; turned on, the heartbeat counts from then", async () => {
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        intents: [{ intentId: "int-a", status: "open" }],
      }),
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal(completed("g1", "int-x"));
        yield* advance(2 * HEARTBEAT);
        expect(world.opened).toHaveLength(0);
        expect(world.started).toHaveLength(0);
        const g1 = world.goals["g1"];
        if (g1 === undefined) throw new Error("no goal");
        g1.planAutomatically = true;
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        yield* advance(HEARTBEAT - 1);
        expect(world.opened).toHaveLength(0);
        yield* advance(1 + DEBOUNCE);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  test("a round its main agent's instance cannot run is refused by name, recorded once, and retried on the next check — not in a loop", async () => {
    const world = makeWorld({ g1: goal() });
    world.refuseRounds({
      reason: "harness_not_ready",
      detail: "Claude Code (work) is not ready: its config folder is missing",
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal(completed("g1", "int-a"));
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        // Nothing more until the next check: the heartbeat, armed from the refusal.
        yield* advance(HEARTBEAT - DEBOUNCE - 1);
        expect(world.opened).toHaveLength(1);
        yield* advance(DEBOUNCE + 1 + DEBOUNCE);
        expect(world.opened).toHaveLength(2);
        expect(world.refusals).toEqual([
          {
            goalId: "g1",
            intentId: undefined,
            detail:
              "Claude Code (work) is not ready: its config folder is missing",
          },
        ]);
        // The instance comes back: the next check opens the round.
        world.refuseRounds(undefined);
        yield* advance(HEARTBEAT + DEBOUNCE);
        expect(world.opened).toHaveLength(3);
        expect(world.running).toHaveLength(1);
      }),
    );
  });

  test("after a restart the heartbeat is armed from startup and nothing starts before begin", async () => {
    const world = makeWorld({
      g1: goal({ intents: [{ intentId: "int-a", status: "open" }] }),
      g2: goal({ planAutomatically: false }),
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        // During the sweep: a chain driven on completes an intent; nothing may start.
        yield* signal(completed("g1", "int-z"));
        yield* advance(DEBOUNCE * 3);
        expect(world.opened).toHaveLength(0);
        expect(world.started).toHaveLength(0);
        yield* loop.begin;
        yield* settle;
        expect(yield* loop.armed).toEqual([`${TARGET}/g1`]);
        // One dispatch check per goal once the sweep is done.
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        expect(world.started[0]?.startedAutomatically).toBe(true);
      }),
    );
  });
});

/* ── Dispatch ───────────────────────────────────────────────────────────────── */

describe("automatic dispatch (6c decision 3)", () => {
  test("oldest open intent first, never more than Run at most; the next starts when a run lets its folder go", async () => {
    const world = makeWorld({
      g1: goal({
        intents: [
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["int-1"]);
        // An intent opened meanwhile, and a heartbeat's check: still one in flight.
        yield* signal({
          _tag: "intentOpened",
          targetId: TARGET,
          goalId: "g1",
          intentId: "int-2",
        });
        expect(world.started).toHaveLength(1);
        // int-1's chain completes and lets the folder go: int-2 starts.
        world.active.splice(0);
        const g1 = world.goals["g1"];
        if (g1 !== undefined)
          g1.intents[0] = { intentId: "int-1", status: "closed_by_planner" };
        yield* signal({
          _tag: "runEnded",
          targetId: TARGET,
          goalId: "g1",
          intentId: "int-1",
        });
        expect(world.started.map((each) => each.intentId)).toEqual([
          "int-1",
          "int-2",
        ]);
      }),
    );
  });

  test("an intent whose chain holds it — a handoff summary being written — counts as running", async () => {
    const world = makeWorld({
      g1: goal({
        intents: [
          // Claimed in the store with no run of this process: its summary is being taken.
          { intentId: "int-1", status: "claimed" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started).toHaveLength(0);
      }),
    );
  });

  test("Proposed, Rejected, Closed by planner and paused-chain intents never start; Run at most 2 starts two", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 2,
        intents: [
          { intentId: "int-proposed", status: "proposed" },
          { intentId: "int-rejected", status: "rejected" },
          { intentId: "int-closed", status: "closed_by_planner" },
          { intentId: "int-paused", status: "open", leftOpenByChain: true },
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
          { intentId: "int-3", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual([
          "int-1",
          "int-2",
        ]);
      }),
    );
  });

  test("two dispatch checks racing never start two attempts past Run at most", async () => {
    const gate = Deferred.makeUnsafe<void>();
    const world = makeWorld({
      g1: goal({
        intents: [
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    world.startScript.set("int-1", { _tag: "run", gate });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        // int-1's start is still being answered when two more checks arrive.
        for (const intentId of ["int-1", "int-2"])
          yield* signal({
            _tag: "intentOpened",
            targetId: TARGET,
            goalId: "g1",
            intentId,
          });
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["int-1"]);
      }),
    );
  });

  test("a start refused for a down instance is recorded once by name and retried on the next check; another intent may start meanwhile", async () => {
    const world = makeWorld({
      g1: goal({
        intents: [
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    const detail =
      "Pi (lab) is configured but not ready: its binary would not start; nothing was started";
    world.startScript.set("int-1", {
      _tag: "refuse",
      reason: "harness_not_ready",
      detail,
    });
    world.startScript.set("int-2", {
      _tag: "refuse",
      reason: "harness_not_ready",
      detail,
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual([
          "int-1",
          "int-2",
        ]);
        // No loop: nothing more without a check.
        yield* advance(HEARTBEAT - 1);
        expect(world.started).toHaveLength(2);
        // The heartbeat is a check; the same refusal is not recorded again.
        yield* advance(1);
        expect(world.started).toHaveLength(4);
        expect(world.refusals.map((each) => each.intentId)).toEqual([
          "int-1",
          "int-2",
        ]);
        expect(world.refusals[0]?.detail).toBe(detail);
        // The instance is back: the next check starts the oldest.
        world.startScript.delete("int-1");
        yield* signal({
          _tag: "runEnded",
          targetId: TARGET,
          goalId: "g1",
          intentId: "int-0",
        });
        expect(world.started.at(-1)?.intentId).toBe("int-1");
        expect(world.active.map((run) => run.intentId)).toEqual(["int-1"]);
      }),
    );
  });

  test("a start refused because the target filled meanwhile ends the check unrecorded: the intent only waits (goal port W1)", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 3,
        intents: [
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    // An operator's Run took the target's last place between the check and this start.
    world.startScript.set("int-1", {
      _tag: "refuse",
      reason: "target_at_capacity",
      detail:
        "target 'shop' runs at most 1 attempt at once across its goals, and 1 is running: attempt att-9",
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["int-1"]);
        expect(world.refusals).toEqual([]);
      }),
    );
  });
});

describe("a start the operator stopped (goal port G1, D1 review M1)", () => {
  test("a loop-made start the operator stopped is not recorded as a refusal: the intent is paused, and the loop never says it tries again", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 2,
        intents: [
          { intentId: "int-1", status: "open", createdAt: 1 },
          { intentId: "int-2", status: "open", createdAt: 2 },
        ],
      }),
    });
    // The operator pressed Stop while the loop's start of int-1 was still starting.
    world.startScript.set("int-1", {
      _tag: "refuse",
      reason: "stopped",
      detail: "stopped by the operator while it started",
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        // The check carried on to the next intent, and recorded nothing for int-1.
        expect(world.started.map((each) => each.intentId)).toEqual([
          "int-1",
          "int-2",
        ]);
        expect(world.refusals).toEqual([]);
      }),
    );
  });
});

/* ── The target's cap and the checks (goal port W1, B1 review L2/L3) ────────── */

/** A run of the world ends, as the run supervisor announces it: its intent is done. */
const runEnds = (world: World, intentId: string): LoopSignal => {
  const index = world.active.findIndex((run) => run.intentId === intentId);
  const run = world.active[index];
  if (run === undefined) throw new Error(`no run of ${intentId}`);
  world.active.splice(index, 1);
  for (const each of Object.values(world.goals))
    for (const intent of each.intents)
      if (intent.intentId === intentId) intent.status = "rejected";
  return {
    _tag: "runEnded",
    targetId: TARGET,
    goalId: run.goalId,
    intentId,
  };
};

describe("Run at most (whole target) and the dispatch checks (goal port W1)", () => {
  test("the target's cap holds across its goals, oldest intent first across them", async () => {
    const world = makeWorld(
      {
        g1: goal({
          maxConcurrent: 2,
          intents: [
            { intentId: "a1", status: "open", createdAt: 10 },
            { intentId: "a2", status: "open", createdAt: 30 },
          ],
        }),
        g2: goal({
          maxConcurrent: 2,
          intents: [{ intentId: "b1", status: "open", createdAt: 20 }],
        }),
      },
      { targetMax: 2 },
    );
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual([
          "a1",
          "b1",
        ]);
        // Each start says whether the folder is the target's own (attempt folders inside).
        expect(world.started.map((each) => each.targetFolder)).toEqual([
          true,
          true,
        ]);
        yield* signal(runEnds(world, "b1"));
        expect(world.started.map((each) => each.intentId)).toEqual([
          "a1",
          "b1",
          "a2",
        ]);
      }),
    );
  });

  test("when a run of one goal ends, another goal's waiting intent starts at once, not at its heartbeat (B1 review L2)", async () => {
    const world = makeWorld(
      {
        g1: goal({
          intents: [{ intentId: "a1", status: "open", createdAt: 1 }],
        }),
        g2: goal({
          intents: [{ intentId: "b1", status: "open", createdAt: 2 }],
        }),
      },
      { targetMax: 1 },
    );
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["a1"]);
        // g1's run ends: g2 has the room now, and nothing waits for g2's own signal.
        yield* signal(runEnds(world, "a1"));
        expect(world.started.map((each) => each.intentId)).toEqual([
          "a1",
          "b1",
        ]);
      }),
    );
  });

  test("a start that never ran gives its place back with placeFreed: another goal's waiting intent starts at once (goal port D1, W1 review L1)", async () => {
    const world = makeWorld(
      {
        g1: goal({
          intents: [{ intentId: "a1", status: "open", createdAt: 1 }],
        }),
        g2: goal({
          intents: [{ intentId: "b1", status: "open", createdAt: 2 }],
        }),
      },
      { targetMax: 1 },
    );
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["a1"]);
        // The operator stops a1 while it starts: its intent goes back paused (not
        // dispatchable), and its place is free.
        const index = world.active.findIndex((run) => run.intentId === "a1");
        world.active.splice(index, 1);
        const a1 = world.goals["g1"]?.intents[0];
        if (a1 !== undefined) {
          a1.status = "open";
          a1.leftOpenByChain = true;
        }
        yield* signal({
          _tag: "placeFreed",
          targetId: TARGET,
          goalId: "g1",
          intentId: "a1",
        });
        expect(world.started.map((each) => each.intentId)).toEqual([
          "a1",
          "b1",
        ]);
      }),
    );
  });

  test("a heartbeat's check is not cut by the round that heartbeat starts (B1 review L3)", async () => {
    const world = makeWorld({ g1: goal({ maxConcurrent: 2 }) });
    const gate = Deferred.makeUnsafe<void>();
    await withLoop(world, ({ loop, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        // Open since startup, and no signal said so: only the heartbeat finds it.
        world.goals["g1"]?.intents.push({ intentId: "int-a", status: "open" });
        world.startScript.set("int-a", { _tag: "run", gate });
        yield* advance(HEARTBEAT);
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        // Its start is slow; meanwhile the heartbeat's round opens and re-arms the heartbeat.
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        expect(world.active.map((run) => run.intentId)).toEqual(["int-a"]);
      }),
    );
  });

  test("a round's end checks off the signal fiber: a slow start holds no other signal (B1 review L3)", async () => {
    const world = makeWorld({
      g1: goal({ maxConcurrent: 2 }),
      g2: goal(),
    });
    const gate = Deferred.makeUnsafe<void>();
    await withLoop(world, ({ loop, signal, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        world.running.push({ roundId: "rnd-op", goalId: "g1" });
        world.goals["g1"]?.intents.push({ intentId: "int-a", status: "open" });
        world.startScript.set("int-a", { _tag: "run", gate });
        // g1's round ends; its check parks in int-a's start.
        yield* endRound("g1");
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        // g2's intent completes meanwhile: its round still starts.
        yield* signal(completed("g2", "int-x"));
        yield* advance(DEBOUNCE);
        expect(world.opened.map((each) => each.goalId)).toEqual(["g2"]);
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
      }),
    );
  });

  test("a check asked for while one runs makes it run once more: a change it read too early is not missed", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 3,
        intents: [{ intentId: "int-a", status: "open" }],
      }),
    });
    const gate = Deferred.makeUnsafe<void>();
    world.startScript.set("int-a", { _tag: "run", gate });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        // An intent opens while the check is in int-a's start: it read the list before.
        world.goals["g1"]?.intents.push({ intentId: "int-b", status: "open" });
        yield* signal({
          _tag: "intentOpened",
          targetId: TARGET,
          goalId: "g1",
          intentId: "int-b",
        });
        expect(world.started.map((each) => each.intentId)).toEqual(["int-a"]);
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual([
          "int-a",
          "int-b",
        ]);
      }),
    );
  });
});

/* ── Triggers the B1 review found untested ──────────────────────────────────── */

describe("the planner's order of a goal's waiting intents (round intentorder)", () => {
  const open = (intentId: string, createdAt: number): FakeIntent => ({
    intentId,
    status: "open",
    createdAt,
  });
  const startedIds = (world: World) =>
    world.started.map((each) => each.intentId);
  /** Starts the loop, then ends whatever runs, one run at a time, until nothing starts. */
  const runAll = (world: World) =>
    withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        while (world.active.length > 0)
          yield* signal(runEnds(world, world.active[0]?.intentId ?? ""));
      }),
    );

  test("listed ones start in list order, then the rest oldest first; an id that no longer waits is passed over", async () => {
    const world = makeWorld({
      g1: goal({
        order: ["gone", "a4", "a2"],
        intents: [open("a1", 1), open("a2", 2), open("a3", 3), open("a4", 4)],
      }),
    });
    await runAll(world);
    expect(startedIds(world)).toEqual(["a4", "a2", "a1", "a3"]);
  });

  test("what a pause held resumes before anything the list names", async () => {
    const world = makeWorld({
      g1: goal({
        order: ["a2"],
        intents: [
          open("a1", 1),
          open("a2", 2),
          {
            ...open("a3", 3),
            pauseHeld: { resumeFrom: "att-0", workerIndex: 0 },
          },
        ],
      }),
    });
    await runAll(world);
    expect(world.resumed.map((each) => each.intentId)).toEqual(["a3"]);
    expect(startedIds(world)).toEqual(["a2", "a1"]);
  });

  test("the order is read again at each check: one saved while an intent runs decides the next start, and a running round holds nothing back", async () => {
    const world = makeWorld({
      g1: goal({
        intents: [open("a1", 1), open("a2", 2), open("a3", 3)],
      }),
    });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(startedIds(world)).toEqual(["a1"]);
        world.running.push({ roundId: "rnd-planning", goalId: "g1" });
        const g1 = world.goals["g1"];
        if (g1 !== undefined) g1.order = ["a3"];
        yield* signal(runEnds(world, "a1"));
        expect(startedIds(world)).toEqual(["a1", "a3"]);
      }),
    );
  });

  test("a listed intent whose start is refused does not block the ones behind it", async () => {
    const world = makeWorld({
      g1: goal({
        order: ["a3", "a2"],
        intents: [open("a1", 1), open("a2", 2), open("a3", 3)],
      }),
    });
    world.startScript.set("a3", {
      _tag: "refuse",
      reason: "harness_not_ready",
      detail: "Claude Code is down",
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(startedIds(world)).toEqual(["a3", "a2"]);
        expect(world.active.map((run) => run.intentId)).toEqual(["a2"]);
      }),
    );
  });

  test("a list moves a goal's own intents only: the target's slots go round its goals as they would with no list", async () => {
    const twoGoals = (order?: readonly string[]) =>
      makeWorld(
        {
          g1: goal({
            maxConcurrent: 5,
            intents: [open("a1", 1), open("a2", 4), open("a3", 6)],
            ...(order === undefined ? {} : { order }),
          }),
          g2: goal({
            maxConcurrent: 5,
            intents: [open("b1", 2), open("b2", 3), open("b3", 5)],
          }),
        },
        { targetMax: 1 },
      );
    const plain = twoGoals();
    await runAll(plain);
    expect(startedIds(plain)).toEqual(["a1", "b1", "b2", "a2", "b3", "a3"]);
    // g1's oldest intent ordered last: it takes g1's last turn, and g1 no more turns.
    const listed = twoGoals(["a3", "a2", "a1"]);
    await runAll(listed);
    expect(startedIds(listed)).toEqual(["a3", "b1", "b2", "a2", "b3", "a1"]);
  });

  test("within one check that starts several, each goal keeps its own turns too, under both caps", async () => {
    const world = makeWorld(
      {
        g1: goal({
          maxConcurrent: 2,
          order: ["a3", "a2"],
          intents: [open("a1", 1), open("a2", 4), open("a3", 6)],
        }),
        g2: goal({
          maxConcurrent: 1,
          intents: [open("b1", 2), open("b2", 3)],
        }),
      },
      { targetMax: 3 },
    );
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(startedIds(world)).toEqual(["a3", "b1", "a2"]);
        // a1 waits on g1's one turn left, the youngest of the three.
        expect(world.goals["g1"]?.intents[0]?.turnAt).toBe(6);
      }),
    );
  });

  /** Which goal each start went to: `a1` and `a3` are the same goal's. */
  const goalsOf = (ids: readonly string[]) => ids.map((id) => id.charAt(0));

  test("two starts of a goal in one check use its two oldest turns, and no turn of a later check (review 1, M1)", async () => {
    const twoGoals = (order?: readonly string[]) =>
      makeWorld(
        {
          g1: goal({
            maxConcurrent: 2,
            intents: [open("a1", 1), open("a2", 2), open("a3", 6)],
            ...(order === undefined ? {} : { order }),
          }),
          g2: goal({
            maxConcurrent: 2,
            intents: [open("b1", 3), open("b2", 4), open("b3", 5)],
          }),
        },
        { targetMax: 2 },
      );
    const plain = twoGoals();
    await runAll(plain);
    expect(startedIds(plain)).toEqual(["a1", "a2", "b1", "b2", "b3", "a3"]);
    const listed = twoGoals(["a3", "a1", "a2"]);
    await runAll(listed);
    expect(startedIds(listed)).toEqual(["a3", "a1", "b1", "b2", "b3", "a2"]);
  });

  test("a listed intent given back by a pause keeps the turn it used, so its goal keeps its place (review 1, M1)", async () => {
    const run = async (order?: readonly string[]) => {
      const world = makeWorld(
        {
          g1: goal({
            intents: [open("a1", 1), open("a2", 6)],
            ...(order === undefined ? {} : { order }),
          }),
          g2: goal({
            intents: [open("b1", 2), open("b2", 3), open("b3", 4)],
          }),
        },
        { targetMax: 1 },
      );
      /** The starts and the resumes, in the one order they came. */
      const went: string[] = [];
      await withLoop(world, ({ loop, signal }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          const [first] = world.active.splice(0, 1);
          const given = world.goals["g1"]?.intents.find(
            (each) => each.intentId === first?.intentId,
          );
          if (first === undefined || given === undefined)
            throw new Error("nothing of g1 ran");
          went.push(first.intentId);
          given.status = "open";
          given.pauseHeld = { resumeFrom: first.attemptId, workerIndex: 0 };
          yield* signal({
            _tag: "runEnded",
            targetId: TARGET,
            goalId: "g1",
            intentId: first.intentId,
          } as unknown as LoopSignal);
          while (world.active.length > 0) {
            const next = world.active[0]?.intentId ?? "";
            went.push(next);
            yield* signal(runEnds(world, next));
          }
        }),
      );
      return went;
    };
    const plain = await run();
    expect(plain).toEqual(["a1", "a1", "b1", "b2", "b3", "a2"]);
    const listed = await run(["a2"]);
    expect(listed).toEqual(["a2", "a2", "b1", "b2", "b3", "a1"]);
    expect(goalsOf(listed)).toEqual(goalsOf(plain));
  });
});

describe("triggers kept and dropped (goal port W1, B1 review test gaps)", () => {
  test("triggers whose round lost the race to an operator's Plan next are kept, and start one round after it", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        // The operator's Plan next opens a round between the loop's check and its open.
        world.refuseRounds({
          reason: "goal_busy",
          detail: "a round of this goal is already running",
        });
        yield* signal(completed("g1", "int-a"));
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        world.refuseRounds(undefined);
        world.running.push({ roundId: "rnd-op", goalId: "g1" });
        yield* endRound("g1");
        yield* advance(DEBOUNCE);
        expect(world.opened).toHaveLength(2);
        expect(world.opened[1]?.trigger).toEqual({
          startedBy: "intent_completed",
          intentIds: ["int-a"],
        });
        // Not recorded as a refusal: nothing was refused but the timing.
        expect(world.refusals).toEqual([]);
      }),
    );
  });

  test("a trigger that arrives while the goal is paused is dropped, not carried into its next round", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        const g1 = world.goals["g1"];
        if (g1 === undefined) throw new Error("no goal");
        g1.status = "paused";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* signal(completed("g1", "int-a"));
        yield* advance(DEBOUNCE * 3);
        expect(world.opened).toHaveLength(0);
        g1.status = "running";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* advance(HEARTBEAT + DEBOUNCE);
        expect(world.opened).toHaveLength(1);
        expect(world.opened[0]?.trigger).toEqual({
          startedBy: "heartbeat",
          intentIds: [],
        });
      }),
    );
  });
});

/* ── Pause and Start (slice 6d, bug-forge B) ────────────────────────────────── */

describe("the first Start and a pause's held intents (slice 6d)", () => {
  test("the first Start opens the goal's first round at once, as the operator's Plan next; it waits for no heartbeat", async () => {
    const world = makeWorld({ g1: goal() });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* signal({ _tag: "goalStarted", targetId: TARGET, goalId: "g1" });
        yield* advance(1);
        expect(world.opened.map((each) => each.trigger.startedBy)).toEqual([
          "plan_next",
        ]);
        // A second goalStarted while that round runs opens nothing more.
        yield* signal({ _tag: "goalStarted", targetId: TARGET, goalId: "g1" });
        yield* advance(1);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  test("a Start with Plan automatically off opens nothing: the operator plans by hand", async () => {
    const world = makeWorld({ g1: goal({ planAutomatically: false }) });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal({ _tag: "goalStarted", targetId: TARGET, goalId: "g1" });
        yield* advance(DEBOUNCE + 1);
        expect(world.opened).toHaveLength(0);
      }),
    );
  });

  test("an intent the pause held is resumed from its attempt and worker, never started fresh; a plain open intent starts as before", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 2,
        intents: [
          {
            intentId: "int-held",
            status: "open",
            pauseHeld: { resumeFrom: "att-old", workerIndex: 1 },
          },
          { intentId: "int-new", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.resumed).toEqual([
          { intentId: "int-held", fromAttemptId: "att-old", workerIndex: 1 },
        ]);
        expect(world.started.map((each) => each.intentId)).toEqual(["int-new"]);
      }),
    );
  });
});

describe("Resume on a goal planned by hand (bug-forge B fix 1, review 1 M2)", () => {
  test("with Plan automatically off, Resume restarts what the pause held — and only that: a never-started intent waits for the operator", async () => {
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        maxConcurrent: 3,
        intents: [
          {
            intentId: "int-held",
            status: "open",
            pauseHeld: { resumeFrom: "att-old", workerIndex: 0 },
          },
          { intentId: "int-new", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* settle;
        expect(world.resumed).toEqual([
          { intentId: "int-held", fromAttemptId: "att-old", workerIndex: 0 },
        ]);
        expect(world.started).toEqual([]);
        // Nor does it plan: no round, no heartbeat.
        yield* advance(HEARTBEAT * 2);
        expect(world.opened).toHaveLength(0);
        expect(world.started).toEqual([]);
      }),
    );
  });

  test("after a restart, a running goal planned by hand resumes what a pause held with no other signal (review 2, L3)", async () => {
    // A held intent not yet resumed when the server stopped (refused at capacity, say):
    // startup is the only signal it gets until something else happens on the goal.
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        intents: [
          {
            intentId: "int-held",
            status: "open",
            pauseHeld: { resumeFrom: "att-old", workerIndex: 1 },
          },
        ],
      }),
    });
    await withLoop(world, ({ loop, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.resumed).toEqual([
          { intentId: "int-held", fromAttemptId: "att-old", workerIndex: 1 },
        ]);
        // Planned by hand: no heartbeat was armed, so no round follows.
        expect(yield* loop.armed).toEqual([]);
        yield* advance(HEARTBEAT * 2);
        expect(world.opened).toHaveLength(0);
      }),
    );
  });

  test("a paused goal planned by hand resumes nothing until it runs again", async () => {
    const world = makeWorld({
      g1: goal({
        status: "paused",
        planAutomatically: false,
        intents: [
          {
            intentId: "int-held",
            status: "open",
            pauseHeld: { resumeFrom: "att-old", workerIndex: 0 },
          },
        ],
      }),
    });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* settle;
        expect(world.resumed).toEqual([]);
      }),
    );
  });
});

/* ── Verdicts owed to parked workers (findings loop F6c) ──────────────────── */

describe("a parked worker's wake", () => {
  const parked = (
    intentId: string,
    over: Partial<FakeIntent> = {},
  ): FakeIntent => ({
    intentId,
    status: "claimed",
    parked: true,
    verdictOwed: "returned",
    ...over,
  });
  /** A run of the target ended: the signal that makes the loop check it again. */
  const check: LoopSignal = {
    _tag: "runEnded",
    targetId: TARGET,
    goalId: "g1",
    intentId: "int-running",
  };

  test("a parked worker holds no place: a fresh intent starts beside it while nothing is owed", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 1,
        intents: [
          { intentId: "int-parked", status: "claimed", parked: true },
          { intentId: "int-new", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.woken).toEqual([]);
        expect(world.started.map((each) => each.intentId)).toEqual(["int-new"]);
      }),
    );
  });

  test("a due wake goes ahead of every fresh start, older ones too, and takes the place it needs", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 2,
        intents: [
          { intentId: "int-old", status: "open", createdAt: 1 },
          parked("int-parked", { createdAt: 5 }),
          { intentId: "int-new", status: "open", createdAt: 9 },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        // The wake first; then one fresh start, the oldest, in the place that is left.
        expect(world.order).toEqual(["wake:int-parked", "start:int-old"]);
      }),
    );
  });

  test("with one place under the goal's Run at most the wake takes it, and no fresh intent starts", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 1,
        intents: [
          { intentId: "int-old", status: "open", createdAt: 1 },
          parked("int-parked", { createdAt: 5 }),
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.order).toEqual(["wake:int-parked"]);
      }),
    );
  });

  test("no place under the goal's Run at most: the wake waits and is delivered when a run ends, ahead of the intent that waited longer", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 1,
        intents: [
          { intentId: "int-running", status: "claimed" },
          { intentId: "int-old", status: "open", createdAt: 1 },
          parked("int-parked", { createdAt: 5 }),
        ],
      }),
    });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.order).toEqual([]);
        const running = world.goals["g1"]?.intents[0];
        if (running === undefined) throw new Error("no intent");
        running.status = "closed_by_planner";
        yield* signal(check);
        expect(world.order).toEqual(["wake:int-parked"]);
      }),
    );
  });

  test("the target's Run at most (whole target) holds a wake too: none while it is full, and a wake the supervisor finds no place for ends the check", async () => {
    const full = makeWorld(
      {
        g1: goal({ intents: [{ intentId: "int-running", status: "claimed" }] }),
        g2: goal({ intents: [parked("int-parked")] }),
      },
      { targetMax: 1 },
    );
    await withLoop(full, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(full.order).toEqual([]);
      }),
    );

    // One place under the target's cap, room under the goal's: the wake takes it.
    const one = makeWorld(
      {
        g1: goal({
          maxConcurrent: 3,
          intents: [
            parked("int-parked"),
            { intentId: "int-new", status: "open" },
          ],
        }),
      },
      { targetMax: 1 },
    );
    await withLoop(one, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(one.order).toEqual(["wake:int-parked"]);
      }),
    );

    // The loop saw a place; the supervisor, taking it, did not (another start won it).
    const raced = makeWorld({
      g1: goal({
        maxConcurrent: 3,
        intents: [
          parked("int-parked"),
          { intentId: "int-new", status: "open" },
        ],
      }),
    });
    raced.wakeScript.set("int-parked", "no_place");
    await withLoop(raced, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(raced.order).toEqual(["wake:int-parked"]);
      }),
    );
  });

  test("a paused goal's wake waits until the goal runs again; an ended goal's is never delivered", async () => {
    const world = makeWorld({
      g1: goal({ status: "paused", intents: [parked("int-parked")] }),
      g2: goal({ status: "completed_met", intents: [parked("int-ended")] }),
    });
    await withLoop(world, ({ loop, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal(check);
        expect(world.woken).toEqual([]);
        const g1 = world.goals["g1"];
        if (g1 === undefined) throw new Error("no goal");
        g1.status = "running";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        expect(world.woken).toEqual(["int-parked"]);
      }),
    );
  });

  test("a goal planned by hand still has its wake delivered, though no fresh intent of it starts", async () => {
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        maxConcurrent: 2,
        intents: [
          parked("int-parked"),
          { intentId: "int-new", status: "open" },
        ],
      }),
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.order).toEqual(["wake:int-parked"]);
      }),
    );
  });

  test("a wake that came to nothing takes no place: one that released its claim, and one that must wait, leave the place to a fresh intent", async () => {
    for (const outcome of ["released", "waiting"] as const) {
      const world = makeWorld({
        g1: goal({
          maxConcurrent: 1,
          intents: [
            parked("int-parked"),
            { intentId: "int-new", status: "open" },
          ],
        }),
      });
      world.wakeScript.set("int-parked", outcome);
      await withLoop(world, ({ loop }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          expect(world.order).toEqual(["wake:int-parked", "start:int-new"]);
        }),
      );
    }
  });

  test("a wake that must wait is tried again on the loop's own timer — under a goal planned by hand too, which has no heartbeat: after 5 s, then twice as long each time up to five minutes, until it is delivered; then the timer is gone (F6c fix 1, L2)", async () => {
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        maxConcurrent: 1,
        intents: [parked("int-parked")],
      }),
    });
    world.wakeScript.set("int-parked", "waiting");
    await withLoop(world, ({ loop, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.woken).toHaveLength(1);
        // No signal, no heartbeat: only the retry's own timer asks again.
        yield* advance(WAKE_RETRY_MS - 1);
        expect(world.woken).toHaveLength(1);
        yield* advance(1);
        expect(world.woken).toHaveLength(2);
        // Twice as long each time — 10 s, 20 s, 40 s, … — then never longer than the cap.
        const waits: number[] = [];
        for (let wait = 2 * WAKE_RETRY_MS; wait < WAKE_RETRY_MAX_MS; wait *= 2)
          waits.push(wait);
        waits.push(WAKE_RETRY_MAX_MS, WAKE_RETRY_MAX_MS);
        expect(waits.slice(0, 3)).toEqual([10_000, 20_000, 40_000]);
        expect(WAKE_RETRY_MAX_MS).toBe(300_000);
        let count = 2;
        for (const wait of waits) {
          yield* advance(wait - 1);
          expect(world.woken).toHaveLength(count);
          yield* advance(1);
          count += 1;
          expect(world.woken).toHaveLength(count);
        }
        // What stood in the way passes: the next retry wakes it, and none follows.
        world.wakeScript.delete("int-parked");
        yield* advance(WAKE_RETRY_MAX_MS);
        expect(world.woken).toHaveLength(count + 1);
        expect(world.goals["g1"]?.intents[0]?.parked).toBe(false);
        yield* advance(10 * WAKE_RETRY_MAX_MS);
        expect(world.woken).toHaveLength(count + 1);
      }),
    );
  });

  test("the retry starts from 5 s again for the next wake that waits; a wake with no place, and one that released its claim, arm no timer: the run that frees a place asks for the check (F6c fix 1, L2)", async () => {
    const world = makeWorld({
      g1: goal({
        planAutomatically: false,
        maxConcurrent: 1,
        intents: [parked("int-parked")],
      }),
    });
    world.wakeScript.set("int-parked", "waiting");
    await withLoop(world, ({ loop, advance, signal }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        yield* advance(WAKE_RETRY_MS);
        yield* advance(2 * WAKE_RETRY_MS);
        expect(world.woken).toHaveLength(3);
        // Delivered by a check something else asked for: the timer and its delay go.
        world.wakeScript.delete("int-parked");
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        expect(world.woken).toHaveLength(4);
        // The 20 s retry that was armed is gone with it: no check comes that nobody asked for.
        const checked = world.checks.count;
        yield* advance(10 * WAKE_RETRY_MAX_MS);
        expect(world.woken).toHaveLength(4);
        expect(world.checks.count).toBe(checked);
        // Parked again, and waiting again: the first retry comes after 5 s, not 20.
        const intent = world.goals["g1"]?.intents[0];
        if (intent === undefined) throw new Error("no intent");
        intent.parked = true;
        intent.verdictOwed = "returned";
        world.active.length = 0;
        world.wakeScript.set("int-parked", "waiting");
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        expect(world.woken).toHaveLength(5);
        yield* advance(WAKE_RETRY_MS);
        expect(world.woken).toHaveLength(6);
      }),
    );

    for (const outcome of ["no_place", "released"] as const) {
      const other = makeWorld({
        g1: goal({
          planAutomatically: false,
          maxConcurrent: 1,
          intents: [parked("int-parked")],
        }),
      });
      other.wakeScript.set("int-parked", outcome);
      await withLoop(other, ({ loop, advance }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          expect(other.woken).toHaveLength(1);
          yield* advance(10 * WAKE_RETRY_MAX_MS);
          expect(other.woken).toHaveLength(1);
        }),
      );
    }
  });

  test("a check that tries no wake — its goal paused, or the target full — drops the doubled delay: the next wake that waits is retried after 5 s again (F6c review 2, R2-n3)", async () => {
    for (const blocked of ["paused", "full"] as const) {
      const world = makeWorld(
        {
          g1: goal({
            planAutomatically: false,
            maxConcurrent: 2,
            intents: [parked("int-parked")],
          }),
        },
        { targetMax: 1 },
      );
      world.wakeScript.set("int-parked", "waiting");
      await withLoop(world, ({ loop, advance, signal }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          // Three tries: the delay is at 40 s by now.
          yield* advance(WAKE_RETRY_MS);
          yield* advance(2 * WAKE_RETRY_MS);
          expect(world.woken).toHaveLength(3);
          const g1 = world.goals["g1"];
          if (g1 === undefined) throw new Error("no goal");
          if (blocked === "paused") g1.status = "paused";
          else
            world.active.push({
              intentId: "int-other",
              goalId: "g1",
              attemptId: "att-other",
            });
          yield* signal({
            _tag: "goalChanged",
            targetId: TARGET,
            goalId: "g1",
          });
          yield* advance(10 * WAKE_RETRY_MAX_MS);
          expect(world.woken).toHaveLength(3);
          // Running again with a place free: the wake still waits, and its first retry
          // comes after 5 s, not 40.
          g1.status = "running";
          world.active.length = 0;
          yield* signal({
            _tag: "goalChanged",
            targetId: TARGET,
            goalId: "g1",
          });
          expect(world.woken).toHaveLength(4);
          yield* advance(WAKE_RETRY_MS - 1);
          expect(world.woken).toHaveLength(4);
          yield* advance(1);
          expect(world.woken).toHaveLength(5);
        }),
      );
    }
  });
});

/* ── YOLO mode (round yolo1) ────────────────────────────────────────────────── */

describe("the round YOLO mode begins with", () => {
  const on: LoopSignal = {
    _tag: "yoloTurnedOn",
    targetId: TARGET,
    goalId: "g1",
  };

  test("turned on in a running goal: a round opens at once, once, also with Plan automatically off", async () => {
    for (const planAutomatically of [true, false]) {
      const world = makeWorld({ g1: goal({ planAutomatically }) });
      await withLoop(world, ({ loop, signal, advance }) =>
        Effect.gen(function* () {
          yield* loop.begin;
          yield* settle;
          expect(world.opened).toHaveLength(0);
          world.goals["g1"]!.yolo = "due";
          yield* signal(on);
          yield* advance(1);
          expect(world.opened.map((each) => each.trigger.startedBy)).toEqual([
            "plan_next",
          ]);
          expect(world.checked).toEqual(["g1"]);
          yield* signal(on);
          yield* advance(1);
          expect(world.opened).toHaveLength(1);
        }),
      );
    }
  });

  test("turned on while a round runs: that round's end opens it, and with Plan automatically off nothing opens after it", async () => {
    const world = makeWorld({ g1: goal({ planAutomatically: false }) });
    world.running.push({ roundId: "rnd-before", goalId: "g1" });
    await withLoop(world, ({ loop, signal, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        world.goals["g1"]!.yolo = "due";
        yield* signal(on);
        yield* advance(1);
        expect(world.opened).toHaveLength(0);
        yield* endRound("g1");
        yield* advance(1);
        expect(world.opened).toHaveLength(1);
        yield* endRound("g1");
        yield* advance(HEARTBEAT * 2);
        expect(world.opened).toHaveLength(1);
      }),
    );
  });

  test("a paused goal gets its round when it is resumed, one never started at its first Start", async () => {
    const world = makeWorld({
      g1: goal({ status: "paused", yolo: "due", planAutomatically: false }),
    });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal(on);
        yield* advance(1);
        expect(world.opened).toHaveLength(0);
        world.goals["g1"]!.status = "running";
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* advance(1);
        expect(world.opened).toHaveLength(1);
      }),
    );
    const fresh = makeWorld({
      g1: goal({ yolo: "due", planAutomatically: false }),
    });
    await withLoop(fresh, ({ signal, advance, loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* signal({ _tag: "goalStarted", targetId: TARGET, goalId: "g1" });
        yield* advance(1);
        expect(fresh.opened).toHaveLength(1);
      }),
    );
  });

  test("a restart opens the round that was due and looks again at what could not be checked; a goal out of YOLO mode gets neither", async () => {
    const world = makeWorld({
      g1: goal({ yolo: "due" }),
      g2: goal({ yolo: "had_its_round" }),
      g3: goal(),
    });
    await withLoop(world, ({ loop, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* advance(1);
        expect(world.opened.map((each) => each.goalId)).toEqual(["g1"]);
        expect([...world.checked].sort()).toEqual(["g1", "g2"]);
      }),
    );
  });

  test("a round's end looks at what could not be checked meanwhile", async () => {
    const world = makeWorld({ g1: goal({ yolo: "had_its_round" }) });
    await withLoop(world, ({ loop, endRound, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* advance(1);
        world.checked.length = 0;
        world.running.push({ roundId: "rnd-x", goalId: "g1" });
        yield* endRound("g1");
        yield* advance(1);
        expect(world.checked).toEqual(["g1"]);
      }),
    );
  });

  test("a refused round is recorded and stays due for the next signal", async () => {
    const world = makeWorld({ g1: goal({ planAutomatically: false }) });
    world.refuseRounds({ reason: "harness_not_ready", detail: "Pi is down" });
    await withLoop(world, ({ loop, signal, advance }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        world.goals["g1"]!.yolo = "due";
        yield* signal(on);
        yield* advance(1);
        expect(world.refusals.map((each) => each.detail)).toEqual([
          "Pi is down",
        ]);
        world.refuseRounds(undefined);
        yield* signal({ _tag: "goalChanged", targetId: TARGET, goalId: "g1" });
        yield* advance(1);
        expect(world.running).toHaveLength(1);
      }),
    );
  });
});
