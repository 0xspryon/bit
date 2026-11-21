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
 *   two, a refused start recorded once and retried on the next check, a busy folder ends a
 *   check, nothing before `begin` (the startup sweep).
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
import { TargetStores } from "../persistence/targetStores";
import { RunSupervisor, type RunInput } from "../run/supervisor";
import { LoopSignals, type LoopSignal } from "../run/steering";
import { GoalLoop } from "./goalLoop";
import { PlanSupervisor } from "./planSupervisor";
import { RoundOpener, type RoundRequest } from "./roundOpener";

const TARGET = "shop";
const HEARTBEAT = 600_000;
const DEBOUNCE = 2_000;

interface FakeIntent {
  readonly intentId: string;
  status: "open" | "claimed" | "proposed" | "rejected" | "closed_by_planner";
  /** Left open by its own chain: waits for the operator's Resume, never for the loop. */
  leftOpenByChain?: boolean;
}

interface FakeGoal {
  status: "running" | "paused" | "completed_met";
  planAutomatically: boolean;
  maxConcurrent: number;
  intents: FakeIntent[];
}

/** What a start does: run, or be refused with a reason; optionally parked until released. */
type StartScript =
  | { readonly _tag: "run"; readonly gate?: Deferred.Deferred<void> }
  | {
      readonly _tag: "refuse";
      readonly reason: RunRefused["reason"];
      readonly detail: string;
    };

/** One world: a target with goals, and recorders for everything the loop calls. */
const makeWorld = (goals: Record<string, FakeGoal>) => {
  const opened: RoundRequest[] = [];
  const started: RunInput[] = [];
  const refusals: {
    readonly goalId: string;
    readonly intentId?: string | undefined;
    readonly detail: string;
  }[] = [];
  const running: { roundId: string; goalId: string }[] = [];
  const active: { intentId: string; goalId: string; attemptId: string }[] = [];
  const startScript = new Map<string, StartScript>();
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
        (goals[goalId]?.intents ?? [])
          .filter(
            (intent) =>
              intent.status === "open" && intent.leftOpenByChain !== true,
          )
          .map((intent, index) => ({
            intentId: intent.intentId,
            createdAt: index,
          })),
      ),
    runningGoals: () =>
      Effect.sync(() =>
        Object.entries(goals)
          .filter(([, goal]) => goal.status === "running")
          .map(([goalId]) => goalId),
      ),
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
            if (roundRefusal !== undefined)
              return yield* new PlanRefused(roundRefusal);
            rounds += 1;
            const roundId = `rnd-${String(rounds)}`;
            running.push({ roundId, goalId: request.goalId });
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
      RunSupervisor,
      RunSupervisor.of({
        start: (input: RunInput) =>
          Effect.gen(function* () {
            started.push(input);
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
        active: Effect.sync(() =>
          active.map((run) => ({ ...run, targetId: TARGET })),
        ),
      } as unknown as RunSupervisor["Service"]),
    ),
  );

  return {
    goals,
    opened,
    started,
    refusals,
    running,
    active,
    startScript,
    refuseRounds: (
      refusal: { reason: PlanRefused["reason"]; detail: string } | undefined,
    ) => {
      roundRefusal = refusal;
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

  test("a busy folder ends the check: no other start would find it free", async () => {
    const world = makeWorld({
      g1: goal({
        maxConcurrent: 3,
        intents: [
          { intentId: "int-1", status: "open" },
          { intentId: "int-2", status: "open" },
        ],
      }),
    });
    world.startScript.set("int-1", {
      _tag: "refuse",
      reason: "workspace_busy",
      detail: "attempt att-9 is already running in /work/shop",
    });
    await withLoop(world, ({ loop }) =>
      Effect.gen(function* () {
        yield* loop.begin;
        yield* settle;
        expect(world.started.map((each) => each.intentId)).toEqual(["int-1"]);
      }),
    );
  });
});
