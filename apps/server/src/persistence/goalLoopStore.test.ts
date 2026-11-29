/**
 * The goal loop's records against a real SQLite file (goal-loop slice 6c, goal port B1):
 * which open intents the loop may start, what is in flight, the loop's refusals and what the
 * round list reads of them, a planner's stop and its retry, and what changed since a round.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { capacityWaits, pausedForOperator } from "../http/intentViews";
import { multiCaseInput, openStartedGoal } from "./fixtures";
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

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-loop-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };

const add = (store: Store, intentId: string) =>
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

describe("which open intents the loop may start", () => {
  test("open ones, oldest first; never proposed, rejected, closed, claimed, or one its chain left open — until it is approved or reopened again", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        for (const id of ["i-1", "i-2", "i-3", "i-4", "i-5", "i-6"])
          yield* add(store, id);
        yield* sql`UPDATE intents SET status = 'proposed' WHERE id = 'i-2'`;
        yield* sql`UPDATE intents SET status = 'rejected' WHERE id = 'i-3'`;
        yield* sql`UPDATE intents SET status = 'closed_by_planner' WHERE id = 'i-4'`;
        // Its chain paused it: open, waiting for the operator's Resume.
        yield* store.endChain({
          intentId: "i-5",
          heldBy: null,
          status: "open",
          kind: "intent.chain.paused",
          payload: { why: "stopped by the operator" },
        });
        // Its chain ran no worker, then the operator approved it again.
        yield* store.endChain({
          intentId: "i-6",
          heldBy: null,
          status: "open",
          kind: "intent.chain.none_ran",
          payload: {},
        });
        const before = yield* store.dispatchableIntents("g");
        yield* sql`UPDATE intents SET status = 'proposed' WHERE id = 'i-6'`;
        yield* store.approveIntent(HOST, "i-6");
        const after = yield* store.dispatchableIntents("g");
        const inFlight = yield* store.workInFlight("g");
        return { before, after, inFlight };
      }),
    );
    expect(read.before.map((each) => each.intentId)).toEqual(["i-1"]);
    expect(read.after.map((each) => each.intentId)).toEqual(["i-1", "i-6"]);
    expect(read.inFlight).toEqual({ claimed: 0, running: 0, waiting: 2 });
  });

  test("in flight counts a running attempt and a claimed intent; the running goals are listed for the startup arm", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        yield* seedRunning(store, "i-r", "att-r");
        yield* sql`UPDATE intents SET status = 'claimed' WHERE id = 'i-r'`;
        yield* openStartedGoal(store, HOST, {
          operationId: "op-h",
          goalId: "h",
          title: "Another goal.",
        });
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'h'`;
        return {
          inFlight: yield* store.workInFlight("g"),
          running: yield* store.runningGoals(),
        };
      }),
    );
    expect(read.inFlight).toEqual({ claimed: 1, running: 1, waiting: 0 });
    expect(read.running).toEqual(["g"]);
  });
});

describe("an Open intent held only by a cap (goal port D1, W1 review N2)", () => {
  test("says goal_at_capacity, then target_at_capacity; nothing with Plan automatically off, when paused, or for one its chain left open", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        yield* openStartedGoal(store, HOST, {
          operationId: "op-h",
          goalId: "h",
          title: "Another goal.",
        });
        for (const id of ["i-1", "i-2", "i-3"]) yield* add(store, id);
        // Left open by its chain: the loop would not start it, so it says nothing.
        yield* store.endChain({
          intentId: "i-3",
          heldBy: null,
          status: "open",
          kind: "intent.chain.paused",
          payload: { why: "stopped by the operator" },
        });
        // Off, with the goal and the target full: still nothing (goal port G1, D1 review
        // R02 — the read used to run on the built-in defaults, where Plan automatically is
        // on, and with nothing claimed, so it proved nothing).
        const defaults = yield* store.goalSettings("g");
        yield* store.saveGoalSettings(
          "g",
          { ...defaults.settings, planAutomatically: false },
          defaults.version,
        );
        const current = yield* store.goalSettings("g");
        yield* sql`UPDATE intents SET status = 'claimed' WHERE id = 'i-1'`;
        const off = yield* capacityWaits(store, TARGET, "g");
        const pausedOff = yield* pausedForOperator(store, "g");
        yield* sql`UPDATE intents SET status = 'open' WHERE id = 'i-1'`;
        yield* store.saveGoalSettings(
          "g",
          { ...current.settings, planAutomatically: true, maxConcurrent: 1 },
          current.version,
        );
        const idle = yield* capacityWaits(store, TARGET, "g");
        const pausedOn = yield* pausedForOperator(store, "g");
        yield* sql`UPDATE intents SET status = 'claimed' WHERE id = 'i-1'`;
        const goalFull = yield* capacityWaits(store, TARGET, "g");
        // The goal has room for two; another goal's run fills the target's one place.
        const raised = yield* store.goalSettings("g");
        yield* store.saveGoalSettings(
          "g",
          { ...raised.settings, maxConcurrent: 2 },
          raised.version,
        );
        yield* sql`UPDATE intents SET status = 'open' WHERE id = 'i-1'`;
        yield* sql`INSERT INTO intents (id, target_id, goal_id, question, status, created_at)
          SELECT 'h-1', target_id, 'h', 'Other?', 'claimed', created_at FROM intents WHERE id = 'i-1'`;
        const targetFull = yield* capacityWaits(store, TARGET, "g");
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = 'g'`;
        const paused = yield* capacityWaits(store, TARGET, "g");
        const pausedGoal = yield* pausedForOperator(store, "g");
        return {
          off,
          idle,
          goalFull,
          targetFull,
          paused,
          pausedOff,
          pausedOn,
          pausedGoal,
        };
      }),
    );
    expect([...read.off]).toEqual([]);
    // The intent its chain left open is the operator's to run (goal port G1, D1 review L3):
    // marked only while the goal runs with Plan automatically on.
    expect([...read.pausedOff]).toEqual([]);
    expect([...read.pausedOn]).toEqual(["i-3"]);
    expect([...read.pausedGoal]).toEqual([]);
    expect([...read.idle]).toEqual([]);
    expect([...read.goalFull]).toEqual([["i-2", "goal_at_capacity"]]);
    expect([...read.targetFull]).toEqual([
      ["i-1", "target_at_capacity"],
      ["i-2", "target_at_capacity"],
    ]);
    expect([...read.paused]).toEqual([]);
  });
});

describe("the loop's refusals", () => {
  test("a refused automatic round is what the round list shows until a round of the goal starts; an intent's goes in its history", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        yield* add(store, "i-1");
        const none = yield* store.pendingLoopRoundRefusal("g");
        yield* store.recordLoopRefusal({
          targetId: TARGET,
          goalId: "g",
          trigger: "heartbeat",
          reason: "harness_not_ready",
          detail: "the main agent's harness 'cc-work' is not ready",
        });
        yield* store.recordLoopRefusal({
          targetId: TARGET,
          goalId: "g",
          intentId: "i-1",
          reason: "harness_not_ready",
          detail: "Pi (lab) is not ready",
        });
        const pending = yield* store.pendingLoopRoundRefusal("g");
        const history = yield* store.intentEvents("i-1");
        yield* Effect.sleep("5 millis");
        yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
        });
        const afterRound = yield* store.pendingLoopRoundRefusal("g");
        return { none, pending, history, afterRound };
      }),
    );
    expect(read.none).toBeUndefined();
    expect(read.pending?.detail).toBe(
      "the main agent's harness 'cc-work' is not ready",
    );
    expect(read.pending?.trigger).toBe("heartbeat");
    expect(read.history.map((each) => each.kind)).toContain(
      "intent.dispatch.refused",
    );
    expect(read.afterRound).toBeUndefined();
  });
});

describe("a planner's stop", () => {
  test("is recorded on a running attempt once, found again by its message id, refused when not running or already stopped", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        yield* seedRunning(store, "i-1", "att-1");
        const stop = {
          attemptId: "att-1",
          intentId: "i-1",
          goalId: "g",
          targetId: TARGET,
          roundId: "r1",
          callerScope: "shop/round/r1",
          operationId: "op-stop",
          messageId: "msg-stop-1",
          reason: "Out of scope",
          message: "The admin API is out of scope.",
          messageDelivered: true,
        };
        const at = yield* store.recordPlannerStop(stop);
        const again = yield* Effect.result(
          store.recordPlannerStop({ ...stop, messageId: "msg-stop-2" }),
        );
        const replay = yield* store.plannerStopByMessageId("msg-stop-1");
        const row = yield* store.loadAttempt("att-1", TARGET);
        yield* store.settleAttempt("att-1", "interrupted");
        yield* seedRunning(store, "i-2", "att-2");
        yield* store.settleAttempt("att-2", "succeeded");
        const settled = yield* Effect.result(
          store.recordPlannerStop({
            ...stop,
            attemptId: "att-2",
            intentId: "i-2",
            messageId: "msg-stop-3",
          }),
        );
        return { at, again, replay, row, settled };
      }),
    );
    expect(read.at).toBeGreaterThan(0);
    expect(read.again._tag).toBe("Failure");
    if (read.again._tag === "Failure")
      expect(read.again.failure).toMatchObject({ reason: "already_stopped" });
    expect(read.replay).toMatchObject({
      attemptId: "att-1",
      roundId: "r1",
      reason: "Out of scope",
      messageDelivered: true,
    });
    expect(read.row?.stopped_by).toBe("planner");
    expect(read.row?.stop_message).toBe("The admin API is out of scope.");
    expect(read.settled._tag).toBe("Failure");
    if (read.settled._tag === "Failure")
      expect(read.settled.failure).toMatchObject({ reason: "not_running" });
  });
});

describe("what changed since the goal's previous round", () => {
  test("intents that reached an outcome, attempts that ended and observations recorded after that round ended, each with its id", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        const first = yield* store.whatChangedSince("g");
        yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
        });
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        yield* Effect.sleep("5 millis");
        const seeded = yield* seedRunning(store, "i-1", "att-1");
        yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: "shop/att-1",
            targetId: TARGET,
            intentId: "i-1",
            attemptId: "att-1",
            harnessSessionId: "ses_att-1",
            workerId: "w",
            attemptFence: seeded.writeFence,
          },
          multiCaseInput({ operationId: "op-obs" }),
        );
        yield* store.settleAttempt("att-1", "succeeded");
        return { first, changed: yield* store.whatChangedSince("g") };
      }),
    );
    expect(read.first.since).toBeUndefined();
    expect(read.changed.since?.roundId).toBe("r1");
    expect(read.changed.attemptsEnded.map((each) => each.attemptId)).toEqual([
      "att-1",
    ]);
    expect(read.changed.observations).toHaveLength(1);
    expect(read.changed.observations[0]?.intentId).toBe("i-1");
  });
  /** One observation under `intentId`'s running attempt. */
  const observe = (
    store: Store,
    intentId: string,
    attemptId: string,
    fence: number,
    operationId: string,
  ) =>
    store.recordObservation(
      {
        _tag: "attempt",
        callerScope: `shop/${attemptId}`,
        targetId: TARGET,
        intentId,
        attemptId,
        harnessSessionId: `ses_${attemptId}`,
        workerId: "w",
        attemptFence: fence,
      },
      multiCaseInput({ operationId }),
    );

  test("measured from when the previous round's planner was briefed, not from its end: what was recorded and finished while it ran is listed (G2 fix 2, G2 review 2 M1)", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        const worker = yield* seedRunning(store, "i-1", "att-1");
        const before = yield* observe(
          store,
          "i-1",
          "att-1",
          worker.writeFence,
          "op-before",
        );
        // The round's opening and briefing are read here …
        const briefedAt = {
          sequence: yield* store.currentSequence,
          at: Date.now(),
        };
        yield* Effect.sleep("5 millis");
        // … and an observation lands before the round's row is written: its briefing did not
        // have it, though the round's start (started_at_sequence) is after it.
        const between = yield* observe(
          store,
          "i-1",
          "att-1",
          worker.writeFence,
          "op-between",
        );
        yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          briefedAt,
        });
        // While the round runs, the worker records and its intent reaches an outcome.
        const during = yield* observe(
          store,
          "i-1",
          "att-1",
          worker.writeFence,
          "op-during",
        );
        yield* store.settleAttempt("att-1", "succeeded");
        yield* sql`UPDATE intents SET status = 'completed_positive',
            completed_at = ${Date.now()} WHERE id = 'i-1'`;
        yield* Effect.sleep("5 millis");
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        const changed = yield* store.whatChangedSince("g");
        return { before, between, during, briefedAt, changed };
      }),
    );
    expect(read.changed.since).toEqual({
      roundId: "r1",
      briefedAt: read.briefedAt.at,
      briefedAtSequence: read.briefedAt.sequence,
    });
    expect(read.changed.observations.map((each) => each.observationId)).toEqual(
      [read.between.observationId, read.during.observationId],
    );
    expect(read.changed.intentsCompleted.map((each) => each.intentId)).toEqual([
      "i-1",
    ]);
    expect(read.changed.attemptsEnded.map((each) => each.attemptId)).toEqual([
      "att-1",
    ]);
  });

  test("a round whose main stage never started is not the previous round: what it would have hidden stays in what changed (G2 review 3 M1)", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        const worker = yield* seedRunning(store, "i-1", "att-1");
        const openAndSettle = (roundId: string, mainStarted: boolean) =>
          Effect.gen(function* () {
            yield* store.openRound(HOST, {
              goalId: "g",
              roundId,
              budget: 1,
              harnessInstanceId: null,
              providerId: null,
              modelId: null,
              harnessSessionId: null,
            });
            yield* sql`INSERT INTO round_stages
                (round_id, stage, kind, definition_id, brief, status, started_at)
              VALUES (${roundId}, 1, 'main', 'main-agent', 'b',
                ${mainStarted ? "done" : "skipped"},
                ${mainStarted ? Date.now() : null})`;
            yield* Effect.sleep("2 millis");
            yield* store.settleRound(
              roundId,
              mainStarted ? "settled" : "uncertain",
              { _tag: "supervisor" },
            );
          });
        yield* openAndSettle("r1", true);
        yield* Effect.sleep("2 millis");
        // Round 2 opens, its main stage is skipped (its harness was down), and a worker
        // records while it is open: no planner reads that observation in round 2.
        yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r2",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
        });
        const unseen = yield* observe(
          store,
          "i-1",
          "att-1",
          worker.writeFence,
          "op-unseen",
        );
        yield* sql`INSERT INTO round_stages
            (round_id, stage, kind, definition_id, brief, status)
          VALUES ('r2', 1, 'main', 'main-agent', 'b', 'skipped')`;
        yield* store.settleRound("r2", "uncertain", { _tag: "supervisor" });
        return { unseen, changed: yield* store.whatChangedSince("g") };
      }),
    );
    expect(read.changed.since?.roundId).toBe("r1");
    expect(
      read.changed.observations.map((each) => each.observationId),
    ).toContain(read.unseen.observationId);
  });

  test("a round from before 0021 records no briefing point and is measured from its start", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        const worker = yield* seedRunning(store, "i-1", "att-1");
        yield* observe(store, "i-1", "att-1", worker.writeFence, "op-before");
        const round = yield* store.openRound(HOST, {
          goalId: "g",
          roundId: "r1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
        });
        const during = yield* observe(
          store,
          "i-1",
          "att-1",
          worker.writeFence,
          "op-during",
        );
        yield* store.settleRound("r1", "settled", { _tag: "supervisor" });
        return { round, during, changed: yield* store.whatChangedSince("g") };
      }),
    );
    expect(read.changed.since?.briefedAtSequence).toBe(
      read.round.startedAtSequence,
    );
    expect(read.changed.observations.map((each) => each.observationId)).toEqual(
      [read.during.observationId],
    );
  });
});

describe("an intent its goal's pause held (bug-forge B fix 1, review 1 L4)", () => {
  test("is read back with where it resumes from and the operator's pick; a later reopen makes it a plain open intent again", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-g",
          goalId: "g",
          title: "Coupons are single use.",
        });
        yield* add(store, "i-held");
        yield* add(store, "i-plain");
        yield* add(store, "i-next");
        // A run the operator started on a pick of their own, then wound down.
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Coupons are single use.",
          intentId: "i-held",
          question: "Question i-held?",
          attemptId: "a-held",
          workerId: "w",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-picked",
          modelOptions: null,
          harnessSessionId: "ses_a-held",
          operatorPick: {
            instanceId: "pi",
            model: "gpt-picked",
            modelOptions: [{ id: "thinking", value: "high" }],
          },
        });
        yield* store.endChain({
          intentId: "i-held",
          heldBy: null,
          status: "open",
          kind: "intent.chain.wound_down",
          payload: {
            why: "paused",
            resumeFrom: "a-held",
            workerIndex: 1,
            woundDown: true,
            end: "answered",
          },
        });
        // A chain that moved on as the goal paused: its next worker is held, and carries no
        // pick, even though the attempt it resumes from was started on one (review 2, L2):
        // that pick was the *previous* worker's, and `resume()` applies a hold's pick to
        // whichever worker sits at the hold's index.
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "g",
          goal: "Coupons are single use.",
          intentId: "i-next",
          question: "Question i-next?",
          attemptId: "a-next",
          workerId: "w",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-previous-workers-pick",
          modelOptions: null,
          harnessSessionId: "ses_a-next",
          operatorPick: {
            instanceId: "pi",
            model: "gpt-previous-workers-pick",
            modelOptions: null,
          },
        });
        yield* store.endChain({
          intentId: "i-next",
          heldBy: null,
          status: "open",
          kind: "intent.chain.wound_down",
          payload: {
            why: "paused",
            resumeFrom: "a-next",
            workerIndex: 2,
            woundDown: false,
          },
        });
        const held = yield* store.dispatchableIntents("g");
        const pauseHeld = yield* store.pauseHeld("i-held");
        const nextHeld = yield* store.pauseHeld("i-next");
        // Completed, then reopened by the operator: no longer the pause's to resume.
        yield* sql`UPDATE intents SET status = 'completed_negative' WHERE id = 'i-held'`;
        yield* store.reopenIntent(HOST, "i-held");
        const reopened = yield* store.dispatchableIntents("g");
        const afterReopen = yield* store.pauseHeld("i-held");
        return { held, pauseHeld, nextHeld, reopened, afterReopen };
      }),
    );
    const byId = (rows: typeof read.held) =>
      Object.fromEntries(rows.map((row) => [row.intentId, row.resume]));
    expect(byId(read.held)).toEqual({
      "i-held": { resumeFrom: "a-held", workerIndex: 1, woundDown: true },
      "i-plain": undefined,
      "i-next": { resumeFrom: "a-next", workerIndex: 2, woundDown: false },
    });
    expect(read.pauseHeld).toEqual({
      resumeFrom: "a-held",
      workerIndex: 1,
      woundDown: true,
      pick: {
        instanceId: "pi",
        model: "gpt-picked",
        modelOptions: [{ id: "thinking", value: "high" }],
      },
    });
    expect(read.nextHeld).toEqual({
      resumeFrom: "a-next",
      workerIndex: 2,
      woundDown: false,
    });
    expect(read.nextHeld?.pick).toBeUndefined();
    expect(byId(read.reopened)["i-held"]).toBeUndefined();
    expect(read.reopened.map((row) => row.intentId)).toContain("i-held");
    expect(read.afterReopen).toBeUndefined();
  });
});
