/**
 * The planner's order of a goal's waiting intents and its withdrawal of one (round
 * intentorder), against a real SQLite file: the list saved whole, what it refuses and what
 * it skips, the run order every reader gets, the turn an intent is handed, and a withdrawal
 * that is atomic with a claim on both sides of the race.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builtInGoalSettings } from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { roundChainOf } from "./chainStore";
import { multiCaseInput, openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, callerScopeOf, type RoundCaller } from "./store";
import { TRIAGE_HOLD_KIND } from "./triageStore";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-intent-order-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };
const REASON = "att-1 showed the discount is applied before the total is read.";

/** A target with goal `g`, its round `r1` running, and whatever the test adds. */
const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
  path: string = newDatabasePath(),
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        if ((yield* store.loadGoal("g")) === undefined) {
          yield* openGoal(store, "g");
          yield* openRound(store, "g", "r1");
        }
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(path)),
          ),
        ),
      ),
    ),
  );

const openGoal = (store: Store, goalId: string) =>
  openStartedGoal(store, HOST, {
    operationId: `op-${goalId}`,
    goalId,
    title: `Goal ${goalId}: coupons are single use.`,
  });

const openRound = (store: Store, goalId: string, roundId: string) =>
  store.openRound(HOST, {
    goalId,
    roundId,
    budget: 20,
    harnessInstanceId: null,
    providerId: null,
    modelId: null,
    harnessSessionId: null,
    chain: { ...roundChainOf(builtInGoalSettings()), intentsPerRound: 20 },
  });

const caller = (roundId = "r1", goalId = "g"): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({ _tag: "round", targetId: TARGET, roundId }),
  targetId: TARGET,
  goalId,
  roundId,
  roundFence: 0,
});

/** An intent a planner round promoted: open, or proposed when it asks for approval. */
const planned = (
  store: Store,
  intentId: string,
  over: {
    readonly proposed?: boolean;
    readonly goalId?: string;
    readonly roundId?: string;
    readonly addressesDimension?: string;
    readonly question?: string;
  } = {},
) =>
  store.addRoundIntent(
    caller(over.roundId, over.goalId),
    {
      operationId: `op-${intentId}`,
      goalId: over.goalId ?? "g",
      intentId,
      question: over.question ?? `Question ${intentId}?`,
      anchorObservationIds: [],
      addressesDimension: over.addressesDimension ?? null,
    },
    {
      draftId: null,
      note: null,
      needsApproval: over.proposed === true,
      approvalReason: over.proposed === true ? "It changes stock." : null,
      workerStages: [],
    },
  );

/** One the operator added in the app. */
const operators = (store: Store, intentId: string) =>
  store.addIntent(HOST, {
    operationId: `op-${intentId}`,
    goalId: "g",
    intentId,
    question: `Question ${intentId}?`,
    anchorObservationIds: [],
    addressesDimension: null,
  });

const seedRunning = (store: Store, intentId: string, attemptId: string) =>
  store.seedAttempt({
    targetId: TARGET,
    goalId: "g",
    goal: "Coupons are single use.",
    intentId,
    question: `Question ${intentId}?`,
    attemptId,
    workerId: "w",
    harnessInstanceId: "pi",
    providerId: "openai",
    modelId: "gpt",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
  });

const order = (
  store: Store,
  operationId: string,
  intentIds: readonly string[],
  roundId = "r1",
) =>
  store.setIntentOrder(caller(roundId), {
    operationId,
    intentIds,
    reason: REASON,
  });

const withdraw = (
  store: Store,
  intentId: string,
  over: {
    readonly operationId?: string;
    readonly attemptIds?: readonly string[];
    readonly reason?: string;
  } = {},
) =>
  store.withdrawIntent(caller(), {
    operationId: over.operationId ?? `op-w-${intentId}`,
    intentId,
    reason: over.reason ?? REASON,
    attemptIds: over.attemptIds ?? [],
  });

/** The ids a goal's waiting intents start in. */
const runOrder = (store: Store, goalId = "g") =>
  store
    .dispatchableIntents(goalId)
    .pipe(Effect.map((each) => each.map((intent) => intent.intentId)));

/** What a refused write said: its reason and its sentence. */
const refusal = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.result(effect).pipe(
    Effect.map((result) => {
      if (result._tag === "Success") return { reason: "none", detail: "" };
      const failure = result.failure as unknown as {
        readonly reason?: string;
        readonly detail?: string;
      };
      return { reason: failure.reason ?? "", detail: failure.detail ?? "" };
    }),
  );

describe("set_intent_order in the store", () => {
  test("the list first, in its order, then the rest oldest first; the answer and the saved row say so", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2", "i-3", "i-4"])
          yield* planned(store, id);
        const before = yield* runOrder(store);
        const saved = yield* order(store, "op-1", ["i-4", "i-2"]);
        return {
          before,
          saved,
          after: yield* runOrder(store),
          stored: (yield* store.runOrder("g")).order,
        };
      }),
    );
    expect(read.before).toEqual(["i-1", "i-2", "i-3", "i-4"]);
    expect(read.after).toEqual(["i-4", "i-2", "i-1", "i-3"]);
    expect(read.saved).toEqual({
      runOrder: [
        { intentId: "i-4", listed: true },
        { intentId: "i-2", listed: true },
        { intentId: "i-1", listed: false },
        { intentId: "i-3", listed: false },
      ],
      awaitingApproval: [],
      skipped: [],
      replayed: false,
    });
    expect(read.stored).toMatchObject({
      intentIds: ["i-4", "i-2"],
      reason: REASON,
      roundId: "r1",
      roundNumber: 1,
    });
  });

  test("the latest list wins whole, and an empty one clears it", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2", "i-3"]) yield* planned(store, id);
        yield* order(store, "op-1", ["i-3", "i-2"]);
        yield* order(store, "op-2", ["i-2"]);
        const second = yield* runOrder(store);
        const cleared = yield* order(store, "op-3", []);
        return {
          second,
          cleared,
          after: yield* runOrder(store),
          stored: (yield* store.runOrder("g")).order,
        };
      }),
    );
    expect(read.second).toEqual(["i-2", "i-1", "i-3"]);
    expect(read.cleared.runOrder.every((each) => !each.listed)).toBe(true);
    expect(read.after).toEqual(["i-1", "i-2", "i-3"]);
    expect(read.stored).toBeUndefined();
  });

  test("refuses unknown ids, another goal's and duplicates, naming each; the last order stands", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2"]) yield* planned(store, id);
        yield* openGoal(store, "h");
        yield* openRound(store, "h", "r-h");
        yield* planned(store, "h-1", { goalId: "h", roundId: "r-h" });
        yield* order(store, "op-1", ["i-2"]);
        const bad = yield* refusal(
          order(store, "op-2", ["i-1", "nope", "h-1", "i-1"]),
        );
        const twice = yield* refusal(order(store, "op-3", ["i-1", "i-1"]));
        return { bad, twice, after: yield* runOrder(store) };
      }),
    );
    expect(read.bad.reason).toBe("unknown_intent");
    expect(read.bad.detail).toContain("'nope', 'h-1', no intent of this goal");
    expect(read.bad.detail).toContain("lists 'i-1' more than once");
    expect(read.twice.reason).toBe("invalid");
    expect(read.after).toEqual(["i-2", "i-1"]);
  });

  test("one that started, ended or was closed meanwhile is skipped with why; one its chain or triage holds too", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        for (const id of [
          "i-run",
          "i-done",
          "i-rejected",
          "i-closed",
          "i-paused",
          "i-triage",
          "i-wait",
        ])
          yield* planned(store, id);
        yield* store.claimIntent(HOST, "i-run", "att-run");
        yield* sql`UPDATE intents SET status = 'completed_negative' WHERE id = 'i-done'`;
        yield* sql`UPDATE intents SET status = 'rejected' WHERE id = 'i-rejected'`;
        yield* withdraw(store, "i-closed");
        for (const [intentId, kind] of [
          ["i-paused", "intent.chain.paused"],
          ["i-triage", TRIAGE_HOLD_KIND],
        ] as const)
          yield* store.endChain({
            intentId,
            heldBy: null,
            status: "open",
            kind: kind as "intent.chain.paused",
            payload: {},
          });
        const saved = yield* order(store, "op-1", [
          "i-run",
          "i-done",
          "i-rejected",
          "i-closed",
          "i-paused",
          "i-triage",
          "i-wait",
        ]);
        return { saved, stored: (yield* store.runOrder("g")).order };
      }),
    );
    expect(read.saved.runOrder).toEqual([{ intentId: "i-wait", listed: true }]);
    expect(
      Object.fromEntries(
        read.saved.skipped.map((each) => [each.intentId, each.why]),
      ),
    ).toEqual({
      "i-run": "it already started: attempt att-run holds it",
      "i-done": "it already ended completed_negative",
      "i-rejected": "the operator rejected it",
      "i-closed": "a planner round already closed it",
      "i-paused":
        "its workers ended without an outcome, and it waits for the operator to resume it",
      "i-triage":
        "a positive recorded under it waits for triage, which decides what becomes of it",
    });
    expect(read.stored?.intentIds).toEqual(["i-wait"]);
  });

  test("a proposed one keeps its place and takes it once approved", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* planned(store, "i-1");
        yield* planned(store, "i-2", { proposed: true });
        const saved = yield* order(store, "op-1", ["i-2", "i-1"]);
        const before = yield* runOrder(store);
        yield* store.approveIntent(HOST, "i-2");
        return { saved, before, after: yield* runOrder(store) };
      }),
    );
    expect(read.saved.awaitingApproval).toEqual(["i-2"]);
    expect(read.before).toEqual(["i-1"]);
    expect(read.after).toEqual(["i-2", "i-1"]);
  });

  test("a saved id that no longer waits is ignored, and what the goal's pause held goes first", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2", "i-3"]) yield* planned(store, id);
        yield* order(store, "op-1", ["i-2", "i-3"]);
        yield* store.claimIntent(HOST, "i-2", "att-2");
        const claimed = yield* runOrder(store);
        yield* store.endChain({
          intentId: "i-1",
          heldBy: null,
          status: "open",
          kind: "intent.chain.wound_down",
          payload: { resumeFrom: "att-0", workerIndex: 0, woundDown: true },
        });
        const held = yield* runOrder(store);
        const { order: left } = yield* store.runOrder("g");
        yield* store.claimIntent(HOST, "i-3", "att-3");
        const { order: gone } = yield* store.runOrder("g");
        return { claimed, held, left, gone };
      }),
    );
    // The order as every reader is told it holds what still waits, and is over with that.
    expect(read.left?.intentIds).toEqual(["i-3"]);
    expect(read.gone).toBeUndefined();
    expect(read.claimed).toEqual(["i-3", "i-1"]);
    expect(read.held).toEqual(["i-1", "i-3"]);
  });

  test("a repeated call replays its answer; the same operation_id with another list is a conflict", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2"]) yield* planned(store, id);
        const first = yield* order(store, "op-1", ["i-2"]);
        const again = yield* order(store, "op-1", ["i-2"]);
        const other = yield* refusal(order(store, "op-1", ["i-1"]));
        const events = yield* sql<{
          subject_id: string;
          payload: string;
        }>`SELECT subject_id, payload FROM events WHERE kind = 'plan.order.set'`;
        return { first, again, other, events };
      }),
    );
    expect(read.again).toEqual({ ...read.first, replayed: true });
    expect(read.other.reason).toBe("conflict");
    expect(
      read.events.map((event) => [
        event.subject_id,
        JSON.parse(event.payload) as unknown,
      ]),
    ).toEqual([
      ["g", { goalId: "g", roundId: "r1", intentIds: ["i-2"], reason: REASON }],
    ]);
  });

  test("only the goal's own running round may write it, and not once the goal has ended", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* planned(store, "i-1");
        const stale = yield* refusal(
          store.setIntentOrder(
            { ...caller(), roundFence: 9 },
            { operationId: "op-s", intentIds: ["i-1"], reason: REASON },
          ),
        );
        yield* sql`UPDATE goals SET status = 'ended' WHERE id = 'g'`;
        const ended = yield* refusal(order(store, "op-e", ["i-1"]));
        const kept = yield* refusal(withdraw(store, "i-1"));
        return { stale, ended, kept };
      }),
    );
    expect(read.stale.reason).toBe("stale");
    expect(read.ended.reason).toBe("goal_ended");
    expect(read.kept.reason).toBe("goal_ended");
  });

  test("the saved order survives a restart", async () => {
    const path = newDatabasePath();
    await withStore(
      (store) =>
        Effect.gen(function* () {
          for (const id of ["i-1", "i-2"]) yield* planned(store, id);
          yield* order(store, "op-1", ["i-2"]);
        }),
      path,
    );
    expect(await withStore((store) => runOrder(store), path)).toEqual([
      "i-2",
      "i-1",
    ]);
  });

  test("two that swapped turns stand for each other's, until the operator reopens one; no other intent moves", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2", "i-3"]) yield* planned(store, id);
        const turns = () =>
          store
            .dispatchableIntents("g")
            .pipe(
              Effect.map((each) =>
                Object.fromEntries(
                  each.map(({ intentId, createdAt, turnAt }) => [
                    intentId,
                    turnAt === createdAt ? "its age" : turnAt,
                  ]),
                ),
              ),
            );
        const before = yield* turns();
        yield* store.swapTurns(
          { intentId: "i-2", turnAt: 11 },
          { intentId: "i-1", turnAt: 22 },
        );
        const swapped = yield* turns();
        yield* sql`UPDATE intents SET status = 'rejected' WHERE id = 'i-1'`;
        yield* store.reopenIntent(HOST, "i-1");
        return { before, swapped, reopened: yield* turns() };
      }),
    );
    const age = "its age";
    expect(read.before).toEqual({ "i-1": age, "i-2": age, "i-3": age });
    expect(read.swapped).toEqual({ "i-1": 22, "i-2": 11, "i-3": age });
    expect(read.reopened).toEqual({ "i-1": age, "i-2": 11, "i-3": age });
  });
});

describe("withdraw_intent in the store", () => {
  test("a waiting intent becomes Closed by planner with the round's reason; the operator's Reopen makes it startable again", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        for (const id of ["i-1", "i-2"]) yield* planned(store, id);
        const done = yield* withdraw(store, "i-1");
        const closed = (yield* store.intentsForGoal("g")).find(
          (each) => each.intentId === "i-1",
        );
        const waiting = yield* runOrder(store);
        const claim = yield* refusal(store.claimIntent(HOST, "i-1", "att-1"));
        yield* store.reopenIntent(HOST, "i-1");
        const reopened = yield* runOrder(store);
        yield* store.claimIntent(HOST, "i-1", "att-1");
        return { done, closed, waiting, claim, reopened };
      }),
    );
    expect(read.done).toEqual({ intentId: "i-1", replayed: false });
    expect(read.closed?.status).toBe("closed_by_planner");
    expect(read.closed?.closure).toMatchObject({
      roundId: "r1",
      attemptIds: [],
      conditions: "",
      reason: REASON,
    });
    expect(read.waiting).toEqual(["i-2"]);
    expect(read.claim.detail).toContain(
      "a planner round closed it; Reopen it to run it",
    );
    expect(read.reopened).toEqual(["i-1", "i-2"]);
  });

  test("atomic with the claim, both ways: a claimed intent is not withdrawn, a withdrawn one is not claimed, and of two at once exactly one wins", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const ids = Array.from({ length: 12 }, (_, at) => `i-${String(at)}`);
        yield* planned(store, "i-c");
        yield* store.claimIntent(HOST, "i-c", "att-c");
        const claimedFirst = yield* refusal(withdraw(store, "i-c"));
        for (const id of ids) yield* planned(store, id);
        const both = yield* Effect.forEach(ids, (id, at) =>
          Effect.all(
            at % 2 === 0
              ? [
                  Effect.result(store.claimIntent(HOST, id, `att-${id}`)),
                  Effect.result(withdraw(store, id)),
                ]
              : [
                  Effect.result(withdraw(store, id)),
                  Effect.result(store.claimIntent(HOST, id, `att-${id}`)),
                ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map(
              (results) =>
                results.filter((result) => result._tag === "Success").length,
            ),
          ),
        );
        const statuses = (yield* store.intentsForGoal("g"))
          .filter((each) => ids.includes(each.intentId))
          .map((each) => ({
            status: each.status,
            closed: each.closure !== null,
          }));
        return { claimedFirst, both, statuses };
      }),
    );
    expect(read.claimedFirst.reason).toBe("not_waiting");
    expect(read.claimedFirst.detail).toContain("attempt att-c holds it");
    expect(read.claimedFirst.detail).toContain("the butler's decision");
    expect(read.both).toEqual(read.both.map(() => 1));
    for (const each of read.statuses)
      expect(each.closed).toBe(each.status === "closed_by_planner");
  });

  test("refuses what does not wait, what a pause held, and what the operator added, approved or reopened — each with what to do instead", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        for (const id of ["i-done", "i-held", "i-paused", "i-back", "i-gone"])
          yield* planned(store, id);
        yield* planned(store, "i-prop", { proposed: true });
        yield* planned(store, "i-ok", { proposed: true });
        yield* store.approveIntent(HOST, "i-ok");
        yield* operators(store, "i-mine");
        yield* sql`UPDATE intents SET status = 'completed_positive' WHERE id = 'i-done'`;
        yield* store.endChain({
          intentId: "i-held",
          heldBy: null,
          status: "open",
          kind: "intent.chain.wound_down",
          payload: { resumeFrom: "att-0", workerIndex: 0, woundDown: true },
        });
        yield* store.endChain({
          intentId: "i-paused",
          heldBy: null,
          status: "open",
          kind: "intent.chain.no_result",
          payload: {},
        });
        for (const id of ["i-back", "i-gone"]) yield* withdraw(store, id);
        yield* store.reopenIntent(HOST, "i-back");
        // It waits, but in another goal: not this round's to withdraw (review 1, L3).
        yield* openGoal(store, "h");
        yield* openRound(store, "h", "r-h");
        yield* planned(store, "h-1", { goalId: "h", roundId: "r-h" });
        const answers: Record<string, { reason: string; detail: string }> = {};
        for (const id of [
          "i-done",
          "i-held",
          "i-paused",
          "i-prop",
          "i-ok",
          "i-mine",
          "i-back",
          "i-gone",
          "nope",
          "h-1",
        ])
          answers[id] = yield* refusal(
            withdraw(store, id, { operationId: `op-again-${id}` }),
          );
        return answers;
      }),
    );
    expect(
      Object.fromEntries(
        Object.entries(read).map(([id, each]) => [id, each.reason]),
      ),
    ).toEqual({
      "i-done": "not_waiting",
      "i-held": "not_waiting",
      "i-paused": "not_waiting",
      "i-prop": "not_waiting",
      "i-ok": "operators_intent",
      "i-mine": "operators_intent",
      "i-back": "operators_intent",
      "i-gone": "not_waiting",
      nope: "unknown_intent",
      "h-1": "unknown_intent",
    });
    expect(read["i-prop"]?.detail).toContain("the operator's decision");
    expect(read["i-held"]?.detail).toContain("bit resumes that work first");
    for (const id of ["i-ok", "i-mine", "i-back"])
      expect(read[id]?.detail).toContain("put it last with set_intent_order");
  });

  test("a cited attempt must be the goal's own; a repeated call replays", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* seedRunning(store, "i-a", "att-a");
        yield* planned(store, "i-1");
        const unknown = yield* refusal(
          withdraw(store, "i-1", { attemptIds: ["att-nope"] }),
        );
        const done = yield* withdraw(store, "i-1", { attemptIds: ["att-a"] });
        const again = yield* withdraw(store, "i-1", { attemptIds: ["att-a"] });
        const other = yield* refusal(
          withdraw(store, "i-1", { reason: "Something else entirely." }),
        );
        const events = yield* sql<{
          payload: string;
        }>`SELECT payload FROM events
            WHERE kind = 'intent.closed_by_planner' AND subject_id = 'i-1'`;
        return { unknown, done, again, other, events };
      }),
    );
    expect(read.unknown.reason).toBe("citation");
    expect(read.done.replayed).toBe(false);
    expect(read.again.replayed).toBe(true);
    expect(read.other.reason).toBe("conflict");
    expect(
      read.events.map((event) => JSON.parse(event.payload) as unknown),
    ).toEqual([
      {
        intentId: "i-1",
        goalId: "g",
        roundId: "r1",
        withdrawn: true,
        question: "Question i-1?",
        attemptIds: ["att-a"],
        reason: REASON,
      },
    ]);
  });

  test("its open question and its wording are free again: another intent may take both", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const seeded = yield* seedRunning(store, "i-a", "att-a");
        const recorded = yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-a`,
            targetId: TARGET,
            intentId: "i-a",
            attemptId: "att-a",
            harnessSessionId: "ses_att-a",
            workerId: "w",
            attemptFence: seeded.writeFence,
          },
          multiCaseInput({ operationId: "op-obs" }),
        );
        const address = `${recorded.observationId}#u0`;
        const same = { addressesDimension: address, question: "Same thing?" };
        yield* planned(store, "i-1", same);
        const taken = yield* refusal(planned(store, "i-2", same));
        // Who has the question on, as a worker's and a planner's list of open ones reads it.
        const scheduled = Effect.gen(function* () {
          return [
            ...(yield* store.dimensionSchedulesForIntent("i-a")),
            ...(yield* store.dimensionSchedulesForGoal("g")),
          ].map((each) => each.intentId);
        });
        const before = yield* scheduled;
        yield* withdraw(store, "i-1");
        const after = yield* scheduled;
        const free = yield* refusal(planned(store, "i-3", same));
        return {
          taken,
          free,
          before,
          after,
          waiting: yield* runOrder(store),
        };
      }),
    );
    expect(read.taken.reason).toBe("duplicate");
    expect(read.before).toEqual(["i-1", "i-1"]);
    expect(read.after).toEqual([]);
    expect(read.free.reason).toBe("none");
    expect(read.waiting).toEqual(["i-a", "i-3"]);
  });
});
