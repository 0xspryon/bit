/**
 * A goal paused by an agent that plans it (round savepause1), against a real SQLite file: the
 * recorded pause takes effect when the round is over and not before, as the end of a main
 * agent, a fallback and a butler; when it takes none; what a restart does with one; and what
 * the next round is told once the operator resumed the goal.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  builtInGoalSettings,
  builtInMainEvaluator,
  type StageCheck,
} from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { buildGoalBriefing } from "../briefing/goalBriefing";
import { needsYouCountOf, needsYouViewOf } from "../http/needsYouViews";
import { roundChainOf, type RoundChain } from "./chainStore";
import { openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import {
  ObservationStore,
  callerScopeOf,
  type ButlerCaller,
  type EvaluatorCaller,
  type RoundCaller,
  type RoundSettler,
} from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-pauses-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* use(yield* ObservationStore, yield* SqlClient.SqlClient);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };
const PLAIN = roundChainOf(builtInGoalSettings());
const CHECKED: RoundChain = {
  ...PLAIN,
  fallbackMain: { harness: "pi", model: "zai/glm-5.3", thinking: null },
  mainEvaluator: {
    ...builtInMainEvaluator(),
    pill: { harness: "pi", model: "zai/glm-5.3-flash", thinking: null },
  },
};
const BUTLER = 0;
const MAIN = 1;
const EVALUATOR = 2;
const FALLBACK = 3;
const REASON =
  "The shop's test login answers 401 since this morning. Put a working login in the facts, then resume.";

const main = (roundId: string, fallback?: true): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({
    _tag: "round",
    targetId: TARGET,
    roundId,
    fallback,
  }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  roundFence: 0,
  fallback,
});
const butler = (roundId: string): ButlerCaller => ({
  _tag: "butler",
  callerScope: callerScopeOf({ _tag: "butler", targetId: TARGET, roundId }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  roundFence: 0,
});
const evaluator = (roundId: string, judges = MAIN): EvaluatorCaller => ({
  _tag: "evaluator",
  callerScope: callerScopeOf({
    _tag: "evaluator",
    targetId: TARGET,
    roundId,
    judges,
  }),
  targetId: TARGET,
  goalId: "g",
  roundId,
  judges,
  unreadFrom: null,
  roundFence: 0,
});

const goal = (store: Store) =>
  openStartedGoal(store, HOST, {
    operationId: "op-g",
    goalId: "g",
    title: "Check that a coupon applies once per order",
    endsOnFinding: false,
  });

const start = (store: Store, roundId: string, stage: number) =>
  store.startStage(roundId, stage, {
    harnessSessionId: `ses-${roundId}-${String(stage)}`,
    instanceId: "pi",
    providerId: "p",
    modelId: "m",
    thinking: null,
    message: "Your task is ready.",
    givenDrafts: 0,
    givenSuggestions: 0,
  });

const open = (
  store: Store,
  roundId: string,
  chain: RoundChain = PLAIN,
  stage = MAIN,
) =>
  Effect.gen(function* () {
    yield* store.openRound(HOST, {
      goalId: "g",
      roundId,
      budget: chain.intentsPerRound,
      harnessInstanceId: null,
      providerId: null,
      modelId: null,
      harnessSessionId: null,
      chain,
    });
    yield* start(store, roundId, stage);
  });

const pause = (
  store: Store,
  as: RoundCaller | ButlerCaller,
  constraintId: string | null = null,
  reason = REASON,
) => store.recordRoundPause(as, { reason, constraintId });

const settle = (
  store: Store,
  roundId: string,
  by: RoundSettler = { _tag: "supervisor" },
  as: "settled" | "uncertain" | "interrupted" = "settled",
) => store.settleRound(roundId, as, by);

/** The clock moves on: what follows is later than what came before. */
const later = Effect.sleep("3 millis");

const NOT_REFUSED = { answer: "not_refused" } as const;
const REFUSED = {
  answer: "refused",
  words: "It paused rather than plan the coupon check.",
  quote: "I would rather not.",
} as const;
const NOBODY: StageCheck = {
  answer: "not_checked",
  by: null,
  words: "It gave no answer.",
  quote: null,
};

/** The main agent's run was looked at, and it was refused: its fallback runs. */
const handOver = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    yield* store.finishStage(roundId, MAIN, "done", null);
    yield* start(store, roundId, EVALUATOR);
    yield* store.judgePlanningAgent(evaluator(roundId), REFUSED);
    yield* store.finishStage(roundId, EVALUATOR, "done", null);
    yield* start(store, roundId, FALLBACK);
  });

const seen = (store: Store, roundId: string) =>
  Effect.gen(function* () {
    const round = yield* store.loadRound(roundId);
    const g = yield* store.loadGoal("g");
    return {
      round: round?.status,
      disposition: round?.disposition,
      goal: g?.status,
      windDown: g?.windDown?.why ?? null,
      by: g?.pausedByPlanner?.agent ?? null,
    };
  });

const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : (result.failure as { message: string }).message,
  );

const RUNNING = {
  round: "settled",
  disposition: "goal_paused",
  goal: "running",
  windDown: null,
  by: null,
} as const;

describe("a main agent pauses its goal", () => {
  test("the goal runs until the round is over; then it is paused as by the operator, with who, why and when, and nothing starts", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store);
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "policy",
          rule: "Pause the goal when the login stops working.",
          why: null,
        });
        yield* open(store, "r1");
        const answer = yield* pause(store, main("r1"), rule.id);
        const during = yield* seen(store, "r1");
        const settled = yield* settle(store, "r1");
        const again = yield* settle(store, "r1");
        const g = yield* store.loadGoal("g");
        return {
          rule: rule.id,
          answer,
          during,
          settled: [settled.pausedGoal, again.pausedGoal ?? false],
          after: yield* seen(store, "r1"),
          view: g?.pausedByPlanner,
          round: (yield* store.loadRound("r1"))?.pauseConstraintId,
          next: yield* refusal(open(store, "r2")),
          waiting: yield* needsYouViewOf(store, TARGET, []),
          events: yield* sql<{
            caller_scope: string;
            payload: string;
          }>`SELECT caller_scope, payload FROM events WHERE kind = 'goal.paused'`,
        };
      }),
    );
    expect(read.answer.held).toBe(false);
    expect(read.during).toEqual({
      round: "running",
      disposition: "goal_paused",
      goal: "running",
      windDown: null,
      by: null,
    });
    expect(read.settled).toEqual([true, false]);
    expect(read.after).toEqual({
      ...RUNNING,
      goal: "paused",
      windDown: "paused",
      by: "main",
    });
    expect(read.view).toMatchObject({
      agent: "main",
      roundId: "r1",
      roundNumber: 1,
      reason: REASON,
      constraint: {
        constraintId: read.rule,
        rule: "Pause the goal when the login stops working.",
      },
    });
    expect(read.round).toBe(read.rule);
    expect(read.next).toContain("paused");
    expect(read.waiting.items).toMatchObject([
      {
        kind: "goal_paused",
        goalId: "g",
        key: "goal_paused:r1",
        pause: { agent: "main", roundNumber: 1, reason: REASON },
      },
    ]);
    expect(read.waiting.goals.map((each) => each.goalId)).toEqual(["g"]);
    expect(read.events.length).toBe(1);
    expect(read.events[0]?.caller_scope).toBe(main("r1").callerScope);
    expect(JSON.parse(read.events[0]?.payload ?? "{}")).toEqual({
      goalId: "g",
      from: "running",
      to: "paused",
      first: false,
      by: "main",
      roundId: "r1",
      reason: REASON,
      constraintId: read.rule,
    });
  });

  test("is refused without a reason, with one too long to read, and for a constraint the target has not approved; nothing is recorded", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        const old = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "policy",
          rule: "Old rule.",
          why: null,
        });
        yield* store.retireConstraint(TARGET, old.id);
        yield* open(store, "r1");
        const as = main("r1");
        return {
          empty: yield* refusal(pause(store, as, null, "  ")),
          long: yield* refusal(pause(store, as, null, "x".repeat(1001))),
          unknown: yield* refusal(pause(store, as, "con_nope")),
          retired: yield* refusal(pause(store, as, old.id)),
          after: (yield* store.loadRound("r1"))?.disposition,
          atMost: yield* refusal(pause(store, as, null, "x".repeat(1000))),
        };
      }),
    );
    expect(read.empty).toContain("reason is empty");
    expect(read.long).toContain("1001 characters, and 1000 fit");
    expect(read.unknown).toContain("no approved constraint con_nope");
    expect(read.unknown).toContain("without constraint_id");
    expect(read.retired).toContain("no approved constraint");
    expect(read.after).toBeNull();
    expect(read.atMost).toBe("ok");
  });

  test("a round has one end: no pause after a disposition, no disposition after a pause, and none once it is over", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1");
        yield* store.recordRoundDisposition(main("r1"), "waiting", "Later.");
        const after = yield* refusal(pause(store, main("r1")));
        yield* settle(store, "r1");
        const late = yield* refusal(pause(store, main("r1")));
        yield* open(store, "r2");
        yield* pause(store, main("r2"));
        const twice = yield* refusal(pause(store, main("r2")));
        const other = yield* refusal(
          store.recordRoundDisposition(main("r2"), "waiting", "Later."),
        );
        return { after, late, twice, other, goal: yield* seen(store, "r1") };
      }),
    );
    expect(read.after).toContain("'waiting'");
    expect(read.late).toContain("stale");
    expect(read.twice).toContain("'goal_paused'");
    expect(read.other).toContain("'goal_paused'");
    expect(read.goal.goal).toBe("running");
  });

  test("is no round with nothing new: the streak starts again after it", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        const nothingNew = (roundId: string) =>
          Effect.gen(function* () {
            yield* open(store, roundId);
            yield* store.recordRoundDisposition(
              main(roundId),
              "no_useful_next_action",
              "Nothing left.",
              { noFindingReason: "The help page says it." },
            );
            yield* settle(store, roundId);
            return (yield* store.loadRound(roundId))?.nothingNewStreak;
          });
        const first = yield* nothingNew("r1");
        yield* open(store, "r2");
        yield* pause(store, main("r2"));
        yield* settle(store, "r2");
        const paused = yield* store.loadRound("r2");
        yield* store.setGoalPaused(HOST, "g", false);
        return [
          first,
          paused?.nothingNew,
          paused?.nothingNewStreak,
          yield* nothingNew("r3"),
        ];
      }),
    );
    expect(read).toEqual([1, false, 0, 1]);
  });
});

describe("a pause in a round with a fallback is held like every other end", () => {
  const round = (
    after: (store: Store) => Effect.Effect<unknown, unknown, never>,
  ) =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED);
        const answer = yield* pause(store, main("r1"));
        yield* after(store);
        yield* settle(store, "r1");
        const stages = yield* store.roundStages("r1");
        return {
          held: answer.held,
          after: yield* seen(store, "r1"),
          mainEnd: stages[MAIN]?.recordedEnd?.disposition,
        };
      }),
    );

  test("not refused: it takes effect", async () => {
    const read = await round((store) =>
      store.judgePlanningAgent(evaluator("r1"), NOT_REFUSED),
    );
    expect(read.held).toBe(true);
    expect(read.after).toMatchObject({ goal: "paused", by: "main" });
  });

  test("nobody could look: it stands, as every end does then", async () => {
    const read = await round((store) =>
      store.recordStageCheck("r1", MAIN, NOBODY),
    );
    expect(read.after).toMatchObject({ goal: "paused", by: "main" });
  });

  test("refused, and the fallback goes on planning: the goal is not paused, and the pause stays readable on the main agent's stage", async () => {
    const read = await round((store) =>
      Effect.gen(function* () {
        yield* handOver(store, "r1");
        yield* store.recordRoundDisposition(
          main("r1", true),
          "actionable",
          "Planned the coupon check.",
        );
        yield* store.judgePlanningAgent(evaluator("r1", FALLBACK), NOT_REFUSED);
      }),
    );
    expect(read.mainEnd).toBe("goal_paused");
    expect(read.after).toMatchObject({
      disposition: "actionable",
      goal: "running",
      by: null,
    });
  });

  test("the fallback's own pause takes effect once its run was looked at", async () => {
    const read = await round((store) =>
      Effect.gen(function* () {
        yield* handOver(store, "r1");
        const own = yield* pause(store, main("r1", true));
        expect(own.held).toBe(true);
        expect((yield* store.loadRound("r1"))?.disposition).toBeNull();
        yield* store.judgePlanningAgent(evaluator("r1", FALLBACK), NOT_REFUSED);
      }),
    );
    expect(read.after).toMatchObject({ goal: "paused", by: "fallback" });
  });

  test("both refused: no pause", async () => {
    const read = await round((store) =>
      Effect.gen(function* () {
        yield* handOver(store, "r1");
        yield* pause(store, main("r1", true));
        yield* store.judgePlanningAgent(evaluator("r1", FALLBACK), REFUSED);
      }),
    );
    expect(read.after).toMatchObject({ disposition: null, goal: "running" });
  });

  test("the butler's is held by nobody", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", CHECKED, BUTLER);
        const answer = yield* pause(store, butler("r1"));
        yield* settle(store, "r1");
        return { held: answer.held, after: yield* seen(store, "r1") };
      }),
    );
    expect(read).toMatchObject({
      held: false,
      after: { disposition: "goal_paused", goal: "paused", by: "butler" },
    });
  });
});

describe("a recorded pause takes no effect", () => {
  const paused = (
    meanwhile: (store: Store) => Effect.Effect<unknown, unknown, never>,
    by?: RoundSettler,
  ) =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* later;
        yield* open(store, "r1");
        yield* later;
        yield* pause(store, main("r1"));
        yield* meanwhile(store);
        const settled = yield* settle(store, "r1", by);
        const count = yield* needsYouCountOf(store, TARGET, []);
        return {
          paused: settled.pausedGoal ?? false,
          count,
          after: yield* seen(store, "r1"),
        };
      }),
    );

  test("after Stop round", async () => {
    const read = await paused(() => Effect.void, {
      _tag: "supervisor",
      stoppedByOperator: true,
    });
    expect(read).toEqual({ paused: false, count: 0, after: RUNNING });
  });

  test("when the operator paused the goal themselves: it is theirs, and nothing waits for them", async () => {
    const read = await paused((store) => store.setGoalPaused(HOST, "g", true));
    expect(read).toEqual({
      paused: false,
      count: 0,
      after: { ...RUNNING, goal: "paused", windDown: "paused" },
    });
  });

  test("when they paused and resumed it while the round ran", async () => {
    const read = await paused((store) =>
      Effect.gen(function* () {
        yield* store.setGoalPaused(HOST, "g", true);
        yield* store.setGoalPaused(HOST, "g", false);
      }),
    );
    expect(read.after.goal).toBe("running");
    expect(read.paused).toBe(false);
  });

  test("when they ended it", async () => {
    const read = await paused((store) =>
      store.endGoal(HOST, {
        operationId: "op-end",
        goalId: "g",
        status: "ended",
        endedBy: "operator",
        reason: "Not needed any more.",
      } as never),
    );
    expect(read.after).toMatchObject({ goal: "ended", by: null });
  });

  test("on the word of an agent a safety filter stopped", async () => {
    const read = await paused((store) =>
      store.recordSafetyStop("r1", MAIN, { at: 5, words: "Flagged: shop." }),
    );
    expect(read.after).toMatchObject({ goal: "running", by: null });
  });
});

describe("a server that stops between the recorded pause and its effect", () => {
  const sweep = (chain: RoundChain) =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1", chain);
        yield* pause(store, main("r1"));
        // The next start: the sweep settles the round nothing drives any more.
        const settled = yield* settle(
          store,
          "r1",
          { _tag: "recovery", observed: "missing" } as never,
          "uncertain",
        );
        return {
          paused: settled.pausedGoal ?? false,
          after: yield* seen(store, "r1"),
        };
      }),
    );

  test("the sweep of the next start settles the round, and the goal pauses then", async () => {
    expect(await sweep(PLAIN)).toMatchObject({
      paused: true,
      after: { round: "uncertain", goal: "paused", by: "main" },
    });
  });

  test("one still held for the evaluator takes no effect: the next round looks again", async () => {
    expect(await sweep(CHECKED)).toMatchObject({
      paused: false,
      after: { disposition: null, goal: "running" },
    });
  });
});

describe("after Resume", () => {
  test("the next round is told of the pause once, with who, why, the constraint and both times; an operator's pause is told too", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* open(store, "r1");
        yield* pause(store, main("r1"));
        yield* later;
        yield* settle(store, "r1");
        const before = yield* store.whatChangedSince("g");
        yield* later;
        yield* store.setGoalPaused(HOST, "g", false);
        const told = yield* store.whatChangedSince("g");
        const count = yield* needsYouCountOf(store, TARGET, []);
        yield* later;
        yield* open(store, "r2");
        yield* settle(store, "r2");
        const next = yield* store.whatChangedSince("g");
        yield* later;
        yield* store.setGoalPaused(HOST, "g", true);
        yield* later;
        yield* store.setGoalPaused(HOST, "g", false);
        const operators = yield* store.whatChangedSince("g");
        return {
          before: before.pauses ?? [],
          told: told.pauses,
          count,
          next: next.pauses ?? [],
          operators: operators.pauses,
        };
      }),
    );
    expect(read.before).toEqual([]);
    expect(read.told).toMatchObject([
      {
        planner: {
          roundId: "r1",
          agent: "main",
          reason: REASON,
          constraint: null,
        },
      },
    ]);
    const one = read.told?.[0];
    expect(one?.resumedAt ?? 0).toBeGreaterThan(one?.pausedAt ?? Infinity);
    expect(read.count).toBe(0);
    expect(read.next).toEqual([]);
    expect(read.operators?.map((each) => each.planner)).toEqual([null]);
  });

  test("an attempt a constraint ended is told with the constraint's id, its rule and the worker's words", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store);
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "policy",
          rule: "When the login stops working, pause the goal.",
          why: null,
        });
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Check that a coupon applies once per order",
          intentId: "int_1",
          question: "Does a coupon apply twice?",
          attemptId: "att_1",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "zai",
          modelId: "glm",
          modelOptions: null,
          harnessSessionId: "ses_att_1",
        });
        yield* sql`UPDATE attempts SET end_at = 9000000000000, end_verdict = 'inconclusive',
            end_inconclusive_reason = 'constraint_prohibited',
            end_constraint_id = ${rule.id}, end_reason = 'The login answers 401.'
          WHERE id = 'att_1'`;
        const stops = (yield* store.whatChangedSince("g")).constraintStops;
        yield* store.retireConstraint(TARGET, rule.id);
        return {
          rule: rule.id,
          stops,
          retired: (yield* store.whatChangedSince("g")).constraintStops ?? [],
        };
      }),
    );
    expect(read.stops).toMatchObject([
      {
        attemptId: "att_1",
        intentId: "int_1",
        constraintId: read.rule,
        rule: "When the login stops working, pause the goal.",
        reason: "The login answers 401.",
      },
    ]);
    expect(read.retired).toEqual([]);
  });

  test("in every later briefing, an end from before the Resume says so", async () => {
    const line = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* goal(store);
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Check that a coupon applies once per order",
          intentId: "int_1",
          question: "Does a coupon apply twice?",
          attemptId: "att_1",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "zai",
          modelId: "glm",
          modelOptions: null,
          harnessSessionId: "ses_att_1",
        });
        yield* sql`UPDATE attempts SET end_at = 1000, end_verdict = 'inconclusive',
            end_reason = 'The login answers 401.' WHERE id = 'att_1'`;
        yield* sql`UPDATE intents SET status = 'completed_inconclusive',
            completed_at = 1000 WHERE id = 'int_1'`;
        const briefed = buildGoalBriefing("g").pipe(
          Effect.provideService(ObservationStore, store),
          Effect.map((briefing) =>
            briefing.rendered
              .split("\n")
              .find((each) => each.includes("att_1 ended by its worker")),
          ),
        );
        const before = yield* briefed;
        yield* store.setGoalPaused(HOST, "g", true);
        yield* store.setGoalPaused(HOST, "g", false);
        yield* later;
        // Two rounds later, the pause itself is told no more.
        for (const round of ["r1", "r2"]) {
          yield* open(store, round);
          yield* settle(store, round);
          yield* later;
        }
        return { before, after: yield* briefed };
      }),
    );
    expect(line.before).toContain("inconclusive — The login answers 401.");
    expect(line.after).toContain(
      "inconclusive, before the goal was resumed — The login answers 401.",
    );
  });
});
