/**
 * The wind-down's records against a real SQLite file (slice 6d, bug-forge B): Pause, End and
 * the planner's Met start a goal's wind-down in their own transaction; End during a pause's
 * escalates it without restarting its clock; an attempt and a round are asked once; a
 * force-stop records the call in flight; finishing is once, and only for its own clock.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore } from "./store";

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
  const directory = mkdtempSync(join(tmpdir(), "bit-wind-down-store-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        return yield* use(store, sql);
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

const start = (store: Store, goalId = "g") =>
  openStartedGoal(store, HOST, {
    operationId: `op-${goalId}`,
    goalId,
    title: "Coupons are single use.",
  });

const seedRunning = (store: Store, attemptId: string) =>
  Effect.gen(function* () {
    yield* store.addIntent(HOST, {
      operationId: `op-i-${attemptId}`,
      goalId: "g",
      intentId: `i-${attemptId}`,
      question: "Twice?",
      anchorObservationIds: [],
      addressesDimension: null,
    });
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId: "g",
      goal: "Coupons are single use.",
      intentId: `i-${attemptId}`,
      question: "Twice?",
      attemptId,
      workerId: "w",
      harnessInstanceId: "pi",
      providerId: "openai",
      modelId: "gpt",
      modelOptions: null,
      harnessSessionId: `ses_${attemptId}`,
    });
  });

describe("a goal's wind-down starts with the status change", () => {
  test("Pause starts it, a Start does not; the goal reads it while it is in progress", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* start(store);
        const running = yield* store.loadGoal("g");
        yield* store.setGoalPaused(HOST, "g", true);
        const paused = yield* store.loadGoal("g");
        const unfinished = yield* store.unfinishedWindDowns();
        return { running, paused, unfinished };
      }),
    );
    expect(read.running?.windDown).toBeNull();
    expect(read.paused?.windDown?.why).toBe("paused");
    expect(read.paused?.windDown?.roundId).toBeNull();
    expect(read.unfinished.map((entry) => [entry.goalId, entry.why])).toEqual([
      ["g", "paused"],
    ]);
  });

  test("Pause twice writes nothing new: the clock is the first pause's", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* store.setGoalPaused(HOST, "g", true);
        const first = (yield* store.loadGoal("g"))?.windDown?.startedAt;
        yield* sql`UPDATE goals SET wind_down_started_at = 1000 WHERE id = 'g'`;
        const again = yield* store.setGoalPaused(HOST, "g", true);
        return {
          first,
          again,
          clock: (yield* store.loadGoal("g"))?.windDown?.startedAt,
        };
      }),
    );
    expect(read.first).toBeGreaterThan(0);
    expect(read.again.changed).toBe(false);
    expect(read.clock).toBe(1000);
  });

  test("End during a pause's wind-down escalates it and keeps its clock; Resume then Pause keeps it too", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* store.setGoalPaused(HOST, "g", true);
        yield* sql`UPDATE goals SET wind_down_started_at = 1000 WHERE id = 'g'`;
        // Resume inside the window, then Pause again: the wind-down still runs, same clock.
        yield* store.setGoalPaused(HOST, "g", false);
        const resumed = yield* store.loadGoal("g");
        yield* store.setGoalPaused(HOST, "g", true);
        const repaused = yield* store.loadGoal("g");
        yield* store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "g",
          status: "ended",
          endedBy: "operator",
          reason: "",
        });
        return { resumed, repaused, ended: yield* store.loadGoal("g") };
      }),
    );
    expect(read.resumed?.windDown).toEqual({
      startedAt: 1000,
      why: "paused",
      roundId: null,
    });
    expect(read.repaused?.windDown?.startedAt).toBe(1000);
    expect(read.ended?.status).toBe("ended");
    expect(read.ended?.windDown).toEqual({
      startedAt: 1000,
      why: "ended",
      roundId: null,
    });
  });

  test("Mark as complete starts one as completed; a finished one is not finished twice, and a new Pause starts a new clock", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* store.setGoalPaused(HOST, "g", true);
        yield* sql`UPDATE goals SET wind_down_started_at = 1000 WHERE id = 'g'`;
        const wrongClock = yield* store.finishWindDown({
          goalId: "g",
          startedAt: 999,
          settledBy: "drained",
          forceStopped: 0,
        });
        const finished = yield* store.finishWindDown({
          goalId: "g",
          startedAt: 1000,
          settledBy: "drained",
          forceStopped: 1,
        });
        const twice = yield* store.finishWindDown({
          goalId: "g",
          startedAt: 1000,
          settledBy: "drained",
          forceStopped: 1,
        });
        const after = yield* store.loadGoal("g");
        yield* store.setGoalPaused(HOST, "g", false);
        yield* store.setGoalPaused(HOST, "g", true);
        const second = yield* store.loadGoal("g");
        yield* store.endGoal(HOST, {
          operationId: "op-met",
          goalId: "g",
          status: "completed_met",
          endedBy: "operator",
          reason: "",
        });
        const events = yield* sql<{
          payload: string;
        }>`SELECT payload FROM events WHERE kind = 'goal.wound_down'`;
        return {
          wrongClock,
          finished,
          twice,
          after,
          second,
          completed: yield* store.loadGoal("g"),
          events: events.map((row) => JSON.parse(row.payload) as unknown),
        };
      }),
    );
    expect(read.wrongClock).toBe(false);
    expect(read.finished).toBe(true);
    expect(read.twice).toBe(false);
    expect(read.after?.windDown).toBeNull();
    expect(read.second?.windDown?.startedAt).toBeGreaterThan(1000);
    expect(read.completed?.windDown?.why).toBe("completed");
    expect(read.events).toEqual([
      {
        goalId: "g",
        why: "paused",
        startedAt: 1000,
        settledBy: "drained",
        forceStopped: 1,
      },
    ]);
  });
});

describe("an attempt is asked once", () => {
  test("the first ask is kept with its message; a force-stop records the call in flight once", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1");
        const asked = yield* store.recordAttemptWindDown({
          attemptId: "a-1",
          why: "paused",
          message: "wrap up",
        });
        const again = yield* store.recordAttemptWindDown({
          attemptId: "a-1",
          why: "ended",
          message: "wrap up now",
        });
        yield* store.recordAttemptForceStop({
          attemptId: "a-1",
          uncertainCall: "bash: curl /slow",
        });
        yield* store.recordAttemptForceStop({
          attemptId: "a-1",
          uncertainCall: "bash: other",
        });
        const row = yield* store.loadAttempt("a-1", TARGET);
        return { asked, again, row };
      }),
    );
    expect(read.again).toBe(read.asked);
    expect(read.row?.wind_down_why).toBe("paused");
    expect(read.row?.wind_down_message).toBe("wrap up");
    expect(read.row?.force_stopped_at).not.toBeNull();
    expect(read.row?.uncertain_call).toBe("bash: curl /slow");
  });
});
