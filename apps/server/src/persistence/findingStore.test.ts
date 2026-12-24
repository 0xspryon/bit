/**
 * A target's findings against a real SQLite file (findings loop F6a): every statement of
 * `findingStore.ts` — revision 1 stored once per settling of a finding intent, the planner's
 * update and its refusals, the operator's withdrawal, and a report's stale state derived.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withMarkerIds } from "@bit/contracts";
import { Effect } from "effect";

import { multiCaseInput } from "./fixtures";
import {
  ObservationStore,
  callerScopeOf,
  type AttemptCaller,
  type RoundCaller,
} from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own /tmp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-finding-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const onStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(ObservationStore, use).pipe(
      Effect.scoped,
      Effect.provide(ObservationStore.layer(path)),
      Effect.orDie,
    ),
  );

/** The refusal's reason, detail and current revision, or "ok". */
const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? { reason: "ok", detail: "", current: null as number | null }
      : {
          reason: (result.failure as { reason?: string }).reason ?? "failed",
          detail: (result.failure as { detail?: string }).detail ?? "",
          current:
            (result.failure as { currentRevision?: number | null })
              .currentRevision ?? null,
        },
  );

const T = "acme";
const HOST = { callerScope: `${T}/operator`, targetId: T };
const GOAL = "goal-1";
const INTENT = "intent-1";
const CLAIM =
  "GET /api/v2/invoices/{id} returns another account's invoice to a signed-in customer.";

/** Runs a statement on the file beside the store: the kind and the end no tool writes here. */
const raw = (path: string, statement: string, ...values: unknown[]) =>
  Effect.sync(() => {
    const db = new Database(path);
    try {
      db.query(statement).run(...(values as never[]));
    } finally {
      db.close();
    }
  });

const seed = (
  store: Store,
  attemptId: string,
  over: {
    intentId?: string;
    run?: number;
    goalId?: string;
    index?: number;
  } = {},
) =>
  store.seedAttempt({
    targetId: T,
    goalId: over.goalId ?? GOAL,
    goal: "Account isolation",
    intentId: over.intentId ?? INTENT,
    question: CLAIM,
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi-main",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    chain: {
      run: over.run ?? 1,
      index: over.index ?? 0,
      worker: "{}",
      resumedFrom: null,
    },
  });

const callerFor = (attemptId: string, intentId = INTENT): AttemptCaller => ({
  _tag: "attempt",
  callerScope: callerScopeOf({ _tag: "attempt", targetId: T, attemptId }),
  targetId: T,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const positive = (operationId: string, caidoIds: readonly string[]) =>
  multiCaseInput({
    operationId,
    outcome: "positive",
    // The first is the identity request for the fixture's authenticated actor (Follow-ups M).
    requests: caidoIds.map((caidoId, index) => ({
      caidoId,
      kind: "sent" as const,
      ...(index === 0 ? { identifies: "fixed" } : {}),
    })),
  });

/** What the reports in these tests say beside the intent's claim. */
const IMPACT = "Any signed-in customer reads every other customer's invoices.";
const LIMITATIONS = "Only GET was tried.";

/** The intent's two markers: P1 present, N1 its negative control. */
const withMarkers = (path: string, intentId: string) =>
  raw(
    path,
    `INSERT OR IGNORE INTO finding_intent_markers (intent_id, position, kind, text)
     VALUES (?, 0, 'present', 'Another account''s invoice comes back'),
            (?, 1, 'negative_control', 'The owner reads their own invoice')`,
    intentId,
    intentId,
  );

let reports = 0;
/**
 * The attempt's report on its finding intent — citing `caidoIds`, the claim the intent's
 * own — through triage and review to acceptance (findings loop F6b-1). Answers the finding
 * acceptance stored, or `undefined` when the report was refused (not a finding intent).
 */
const acceptReport = (
  store: Store,
  path: string,
  attemptId: string,
  caidoIds: readonly string[],
  intentId = INTENT,
) =>
  Effect.gen(function* () {
    reports += 1;
    const reportId = `rpt_${String(reports)}`;
    // One result per marker the intent declares: present seen, absent not, control held.
    const declared = yield* Effect.sync(() => {
      const db = new Database(path);
      try {
        return db
          .query(
            `SELECT kind, text FROM finding_intent_markers WHERE intent_id = ?
             ORDER BY position`,
          )
          .all(intentId) as {
          kind: "present" | "absent" | "negative_control";
          text: string;
        }[];
      } finally {
        db.close();
      }
    });
    const begun = yield* Effect.result(
      store.beginReport(
        callerFor(attemptId, intentId),
        {
          operationId: `op-report-${reportId}`,
          claim: CLAIM,
          impact: IMPACT,
          limitations: LIMITATIONS,
          markerResults: withMarkerIds(declared).map((marker) => ({
            marker: marker.id,
            result: marker.kind === "absent" ? "not_observed" : "observed",
            requestIds: [...caidoIds],
          })),
          citedRequests: caidoIds,
          reportBody: "## Steps",
          proofPaths: [],
        },
        {
          reportId,
          snapshotFolder: `/fleet/reports/${reportId}`,
          proofFiles: [],
          harnessSessionId: null,
        },
      ),
    );
    if (begun._tag === "Failure") return undefined;
    for (const [stage, verdict] of [
      ["triage", "valid"],
      ["review", "accepted"],
    ] as const) {
      const runId = `${reportId}-${stage}`;
      yield* store.startReportRun({
        runId,
        reportId,
        stage,
        trigger: "submit",
        definitionId: null,
        harnessSessionId: null,
        instanceId: null,
        driver: null,
        providerId: null,
        modelId: null,
        model: null,
        thinking: null,
      });
      yield* store.recordReportRunVerdict({
        runId,
        reportId,
        verdict,
        reason: "Shown.",
        cause: null,
      });
      yield* store.finishReportRun(runId);
      const move = yield* store.settleReportRun(
        runId,
        (findingId) => `/work/findings/${findingId}/proofs`,
      );
      if (move.findingId !== null) return move.findingId;
    }
    return undefined;
  });

/**
 * One run of a finding intent its worker confirms (findings loop F6b-1): the attempt claims
 * it, records a positive citing `caidoIds`, has its report accepted — which stores the
 * finding — ends Positive and settles; the chain then completes the intent. With `status`
 * `completed_negative` the worker reports nothing and the intent completes Negative.
 */
const confirmRun = (
  store: Store,
  path: string,
  input: {
    readonly attemptId: string;
    readonly run?: number;
    readonly intentId?: string;
    readonly kind?: string;
    readonly status?: "completed_positive" | "completed_negative";
    readonly caidoIds?: readonly string[];
  },
) =>
  Effect.gen(function* () {
    const intentId = input.intentId ?? INTENT;
    const caidoIds = input.caidoIds ?? ["5010", "5012"];
    yield* seed(store, input.attemptId, {
      intentId,
      ...(input.run === undefined ? {} : { run: input.run }),
    });
    yield* raw(
      path,
      `UPDATE intents SET kind = ? WHERE id = ?`,
      input.kind ?? "finding",
      intentId,
    );
    yield* withMarkers(path, intentId);
    yield* store.claimIntent(HOST, intentId, input.attemptId);
    const recorded = yield* store.recordObservation(
      callerFor(input.attemptId, intentId),
      positive(`op-${input.attemptId}`, caidoIds),
    );
    const positiveRun =
      (input.status ?? "completed_positive") === "completed_positive";
    const findingId = positiveRun
      ? yield* acceptReport(store, path, input.attemptId, caidoIds, intentId)
      : undefined;
    yield* raw(
      path,
      `UPDATE attempts SET end_at = 1, end_verdict = ?, end_result = ?,
         end_marker_results = ? WHERE id = ?`,
      positiveRun ? "positive" : "negative",
      positiveRun ? "confirmed" : "markers_absent",
      JSON.stringify([
        { marker: "P1", result: "observed", note: "req 5012" },
        { marker: "N1", result: "observed", note: null },
      ]),
      input.attemptId,
    );
    yield* store.settleAttempt(input.attemptId, "succeeded");
    const ended = yield* store.endChain({
      intentId,
      heldBy: input.attemptId,
      status: input.status ?? "completed_positive",
      kind: "intent.completed",
      payload: { chainRun: input.run ?? 1 },
    });
    return {
      ended: { ...ended, findingId },
      observationId: recorded.observationId,
    };
  });

const round = (roundId: string, fence = 0): RoundCaller => ({
  _tag: "round",
  callerScope: callerScopeOf({ _tag: "round", targetId: T, roundId }),
  targetId: T,
  goalId: GOAL,
  roundId,
  roundFence: fence,
});

const openRound = (store: Store, roundId: string) =>
  store.openRound(HOST, {
    goalId: GOAL,
    roundId,
    budget: 5,
    harnessInstanceId: "pi-main",
    providerId: "openai",
    modelId: "gpt-5.6-sol",
    harnessSessionId: `ses_${roundId}`,
  });

const findingEvents = (store: Store) =>
  Effect.map(store.eventsAfter(0), (events) =>
    events
      .filter((event) => event.kind.startsWith("finding."))
      .map((event) => `${event.kind}:${event.subjectId}`),
  );

describe("revision 1: a finding intent's report accepted", () => {
  test("an accepted report stores revision 1 — its claim, impact and limitations, its worker's positives and the requests it cites — once", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { ended, observationId } = yield* confirmRun(store, path, {
          attemptId: "att-1",
        });
        // A replay of the same step: the intent is no longer claimed, so nothing is stored.
        const replay = yield* refusalOf(
          store.endChain({
            intentId: INTENT,
            heldBy: "att-1",
            status: "completed_positive",
            kind: "intent.completed",
            payload: { chainRun: 1 },
          }),
        );
        const detail = yield* store.findingDetail(T, "F-1");
        return {
          ended,
          observationId,
          replay: replay.reason,
          summaries: yield* store.findingSummaries(T),
          detail,
          events: yield* findingEvents(store),
        };
      }),
    );
    expect(read.ended.findingId).toBe("F-1");
    expect(read.replay).toBe("not_held");
    expect(read.summaries).toHaveLength(1);
    expect(read.summaries[0]).toMatchObject({
      findingId: "F-1",
      number: 1,
      claim: CLAIM,
      revision: 1,
      withdrawnAt: null,
      withdrawReason: null,
      // The report acceptance stored with it.
      report: { state: "current", sourceRevision: 1, needsOperator: false },
      sourceGoal: { goalId: GOAL, title: "Account isolation", ended: false },
      sourceIntent: { intentId: INTENT, question: CLAIM },
      sourceAttemptId: "att-1",
    });
    expect(read.detail?.shown).toMatchObject({
      revision: 1,
      claim: CLAIM,
      impact: IMPACT,
      limitations: LIMITATIONS,
      observationIds: [read.observationId],
      evidenceIds: ["5010", "5012"],
      author: "bit",
      roundId: null,
    });
    expect(read.detail?.history.map((each) => each.revision)).toEqual([1]);
    expect(read.detail?.observations.map((each) => each.observationId)).toEqual(
      [read.observationId],
    );
    expect(read.events).toEqual(["finding.stored:F-1"]);
  });

  test("the file holds the rule too: a second finding for the same settling is refused by its unique key", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) =>
      confirmRun(store, path, { attemptId: "att-1" }),
    );
    const db = new Database(path);
    try {
      const row = db
        .query(
          `SELECT source_intent_id, source_settled_at FROM findings WHERE id = 'F-1'`,
        )
        .get() as { source_intent_id: string; source_settled_at: number };
      expect(() =>
        db
          .query(
            `INSERT INTO findings (id, number, target_id, source_goal_id, source_intent_id,
               source_settled_at, revision, created_at)
             VALUES ('F-2', 2, ?, ?, ?, ?, 1, 1)`,
          )
          .run(T, GOAL, row.source_intent_id, row.source_settled_at),
      ).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });

  test("the intent's completion stores none: a settling with no accepted report, Positive or not, makes no finding", async () => {
    // F6a stored revision 1 when a finding intent completed Positive. That trigger is gone
    // (F6b-1): an intent completed Positive with no report of it accepted stores nothing.
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* raw(
          path,
          `UPDATE intents SET kind = 'finding' WHERE id = ?`,
          INTENT,
        );
        yield* store.claimIntent(HOST, INTENT, "att-1");
        yield* store.recordObservation(
          callerFor("att-1"),
          positive("op-1", ["5010"]),
        );
        yield* raw(
          path,
          `UPDATE attempts SET end_at = 1, end_verdict = 'positive', end_result = 'confirmed'
           WHERE id = 'att-1'`,
        );
        yield* store.settleAttempt("att-1", "succeeded");
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "completed_positive",
          kind: "intent.completed",
          payload: { chainRun: 1 },
        });
        return {
          summaries: yield* store.findingSummaries(T),
          events: yield* findingEvents(store),
        };
      }),
    );
    expect(read.summaries).toEqual([]);
    expect(read.events).toEqual([]);
  });

  test("a report is accepted once: settling its review run again stores no second finding", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { ended } = yield* confirmRun(store, path, {
          attemptId: "att-1",
        });
        const again = yield* store.settleReportRun(
          "rpt_" + String(reports) + "-review",
          (findingId) => `/work/findings/${findingId}/proofs`,
        );
        return { ended, again, summaries: yield* store.findingSummaries(T) };
      }),
    );
    expect(read.ended.findingId).toBe("F-1");
    expect(read.again).toMatchObject({ moved: false, findingId: "F-1" });
    expect(read.summaries).toHaveLength(1);
  });

  test("an exploration intent, and a finding intent that completed Negative, store none", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const exploration = yield* confirmRun(store, path, {
          attemptId: "att-1",
          kind: "exploration",
        });
        const negative = yield* confirmRun(store, path, {
          attemptId: "att-2",
          intentId: "intent-2",
          status: "completed_negative",
        });
        return {
          exploration: exploration.ended.findingId,
          negative: negative.ended.findingId,
          summaries: yield* store.findingSummaries(T),
        };
      }),
    );
    expect(read.exploration).toBeUndefined();
    expect(read.negative).toBeUndefined();
    expect(read.summaries).toEqual([]);
  });

  test("reopened and confirmed again, the same intent makes a second finding: duplicates are allowed", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* store.reopenIntent(HOST, INTENT);
        yield* Effect.sleep("3 millis");
        const again = yield* confirmRun(store, path, {
          attemptId: "att-2",
          run: 2,
          caidoIds: ["6001"],
        });
        return {
          again: again.ended.findingId,
          summaries: (yield* store.findingSummaries(T)).map((each) => [
            each.findingId,
            each.sourceAttemptId,
          ]),
          second: yield* store.findingDetail(T, "F-2"),
        };
      }),
    );
    expect(read.again).toBe("F-2");
    expect(read.summaries).toEqual([
      ["F-1", "att-1"],
      ["F-2", "att-2"],
    ]);
    // The second rests on its own run's positive only.
    expect(read.second?.shown.evidenceIds).toEqual(["6001"]);
  });
});

/**
 * The must-not halves of the store rule (F6a review 1, L5): mutants that kept a dismissed
 * positive in revision 1, or an un-ended worker's positives beside the ended worker's, and
 * one that let `update_finding` name a dismissed observation, all survived before these.
 */
describe("revision 1 leaves out what does not confirm it", () => {
  test("a positive the operator dismissed is not part of the finding, and update_finding refuses to name it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* raw(
          path,
          `UPDATE intents SET kind = 'finding' WHERE id = ?`,
          INTENT,
        );
        yield* store.claimIntent(HOST, INTENT, "att-1");
        // Its triager could not check it, so it was recorded pending; the operator dismissed it.
        const begun = yield* store.beginTriage(
          callerFor("att-1"),
          positive("op-dismissed", ["7001"]),
        );
        if (begun._tag !== "started") throw new Error(begun._tag);
        const pending = yield* store.settleTriage(begun.triageId, {
          status: "pending",
          cause: "triager_failed",
          reason: "The triager's session failed.",
        });
        if (pending._tag !== "recorded") throw new Error(pending._tag);
        const dismissedId = pending.result.observationId;
        yield* store.resolvePendingTriage(begun.triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "7001 is the caller's own invoice.",
        });
        const kept = yield* store.recordObservation(
          callerFor("att-1"),
          positive("op-kept", ["5010"]),
        );
        yield* withMarkers(path, INTENT);
        const ended = {
          findingId: yield* acceptReport(store, path, "att-1", ["5010"]),
        };
        yield* openRound(store, "rnd-1");
        const named = yield* refusalOf(
          store.updateFinding(round("rnd-1"), {
            operationId: "op-u-dismissed",
            findingId: "F-1",
            baseRevision: 1,
            observationIds: [kept.observationId, dismissedId],
            whatChanged: "Rests on the dismissed one too.",
          }),
        );
        return {
          ended,
          dismissedId,
          keptId: kept.observationId,
          shown: (yield* store.findingDetail(T, "F-1"))?.shown,
          named,
        };
      }),
    );
    expect(read.ended.findingId).toBe("F-1");
    expect(read.shown?.observationIds).toEqual([read.keptId]);
    expect(read.shown?.evidenceIds).toEqual(["5010"]);
    expect(read.named.reason).toBe("unknown_ids");
    expect(read.named.detail).toContain(read.dismissedId);
    expect(read.named.detail).toContain("dismissed by triage");
  });

  test("an earlier worker of the run that never ended is not part of it beside the worker whose report was accepted", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* raw(
          path,
          `UPDATE intents SET kind = 'finding' WHERE id = ?`,
          INTENT,
        );
        yield* store.claimIntent(HOST, INTENT, "att-1");
        // Worker 1 records a positive and is stopped before it ends.
        const unended = yield* store.recordObservation(
          callerFor("att-1"),
          positive("op-unended", ["7002"]),
        );
        yield* store.settleAttempt("att-1", "interrupted");
        // The chain hands to worker 2, which ends Positive on its own positive.
        yield* seed(store, "att-2", { index: 1 });
        yield* store.claimIntent(HOST, INTENT, "att-2", {
          _tag: "handover",
          from: "att-1",
          index: 1,
        });
        const confirming = yield* store.recordObservation(
          callerFor("att-2"),
          positive("op-confirming", ["6001"]),
        );
        yield* withMarkers(path, INTENT);
        const ended = {
          findingId: yield* acceptReport(store, path, "att-2", ["6001"]),
        };
        return {
          ended,
          unendedId: unended.observationId,
          confirmingId: confirming.observationId,
          finding: (yield* store.findingSummaries(T))[0],
          shown: (yield* store.findingDetail(T, "F-1"))?.shown,
        };
      }),
    );
    expect(read.ended.findingId).toBe("F-1");
    expect(read.shown?.observationIds).toEqual([read.confirmingId]);
    expect(read.shown?.observationIds).not.toContain(read.unendedId);
    expect(read.shown?.evidenceIds).toEqual(["6001"]);
    expect(read.finding?.sourceAttemptId).toBe("att-2");
  });
});

/**
 * F5's contested mark, carried (F6a review 1, L3, ruled: carry the mark). The reviewer's
 * probe P1: worker 1's positive was triaged valid, but the result its session ended with was
 * dismissed over request 5010; worker 2, carrying on that session, confirmed on its own
 * request and its report was accepted (F6b-1: a finding rests on its reporting session's
 * positives). Revision 1 rests on both — and says which one, and which request, is
 * contested.
 */
describe("a finding that rests on a contested positive says so", () => {
  test("the observation and the request its dismissed result check was over carry the mark and the reason; the other carries none", async () => {
    const path = newDatabasePath();
    const REASON = "Request 5010 shows the caller's own invoice.";
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* raw(
          path,
          `UPDATE intents SET kind = 'finding' WHERE id = ?`,
          INTENT,
        );
        yield* store.claimIntent(HOST, INTENT, "att-1");
        const one = yield* store.recordObservation(
          callerFor("att-1"),
          positive("op-a1", ["5010", "5011"]),
        );
        yield* raw(
          path,
          `UPDATE attempts SET end_at = 1, end_verdict = 'positive' WHERE id = ?`,
          "att-1",
        );
        yield* store.settleAttempt("att-1", "succeeded");
        // Its positive was checked valid; the result its session ended with was dismissed
        // over 5010. No tool triages a finding intent's result yet, so both rows are written
        // here, as F5's contested-mark tests write them.
        yield* raw(
          path,
          `INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
             operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
             tested_claim, result_line, input, requests, observation_id, status, cause,
             verdict_reason, decided_by, created_at, updated_at, subject)
           VALUES ('tri-o1', ?, ?, 'att-1', 'k-o1', 'op-a1', 'sc', 'ses_att-1', 'worker-1', 'h',
             'ck2', 'obs claim', 'rl', '{}', '[{"caidoId":"5010","kind":"sent"}]', ?, 'valid',
             NULL, 'ok', 'triager', 1, 1, 'observation')`,
          T,
          INTENT,
          one.observationId,
        );
        yield* raw(
          path,
          `INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
             operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
             tested_claim, result_line, input, requests, observation_id, status, cause,
             verdict_reason, decided_by, created_at, updated_at, subject, dismissal)
           VALUES ('tri-r1', ?, ?, 'att-1', 'k-r1', 'end', 'sc', 'ses_att-1', 'worker-1', 'h',
             'ck', 'result claim', 'rl', '{}', '[{"caidoId":"5010","kind":"sent"}]', ?,
             'dismissed', NULL, ?, 'triager', 2, 2, 'result', 1)`,
          T,
          INTENT,
          one.observationId,
          REASON,
        );
        yield* seed(store, "att-2", { index: 1 });
        // Worker 2 carries on worker 1's session (a Resume): its report rests on both.
        yield* raw(
          path,
          `UPDATE attempts SET continues_attempt_id = 'att-1' WHERE id = 'att-2'`,
        );
        yield* store.claimIntent(HOST, INTENT, "att-2", {
          _tag: "handover",
          from: "att-1",
          index: 1,
        });
        const two = yield* store.recordObservation(
          callerFor("att-2"),
          positive("op-a2", ["6001"]),
        );
        yield* withMarkers(path, INTENT);
        yield* acceptReport(store, path, "att-2", ["5010", "5011", "6001"]);
        return {
          one: one.observationId,
          two: two.observationId,
          detail: yield* store.findingDetail(T, "F-1"),
        };
      }),
    );
    // Nothing is left out of revision 1.
    expect(read.detail?.shown.observationIds).toEqual([read.one, read.two]);
    expect(read.detail?.shown.evidenceIds).toEqual(["5010", "5011", "6001"]);
    const [first, second] = read.detail?.observations ?? [];
    expect(first?.observationId).toBe(read.one);
    // Only 5010: the dismissed check was over it, not over 5011.
    expect(first?.contested).toEqual({
      reason: REASON,
      decidedBy: "triager",
      requestIds: ["5010"],
    });
    expect(second?.observationId).toBe(read.two);
    expect(second?.contested).toBeUndefined();
  });
});

describe("what a finding builds on (A14 P1, P8)", () => {
  test("the linked intents in their order with every observation of theirs, then an intent only reached through an observation, with the ones the revision names", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        // Three exploration intents: two linked (one in a goal that has ended), one not.
        // Made in another order than they are linked in, so the order shown is the links'.
        const recorded: Record<string, string[]> = {};
        let caidoId = 7000;
        for (const [intentId, goalId, count] of [
          ["intent-a", GOAL, 2],
          ["intent-b", "goal-2", 1],
          ["intent-c", GOAL, 2],
        ] as const) {
          const attemptId = `att-${intentId}`;
          yield* seed(store, attemptId, { intentId, goalId });
          yield* store.claimIntent(HOST, intentId, attemptId);
          for (let index = 0; index < count; index += 1) {
            const one = yield* store.recordObservation(
              callerFor(attemptId, intentId),
              positive(`op-${intentId}-${String(index)}`, [
                String((caidoId += 1)),
              ]),
            );
            (recorded[intentId] ??= []).push(one.observationId);
          }
        }
        yield* confirmRun(store, path, { attemptId: "att-1" });
        for (const [linked, position] of [
          ["intent-b", 0],
          ["intent-a", 1],
        ] as const)
          yield* raw(
            path,
            `INSERT INTO finding_intent_links VALUES (?, ?, ?)`,
            INTENT,
            linked,
            position,
          );
        yield* raw(
          path,
          `UPDATE goals SET status = 'completed_met', ended_at = 777 WHERE id = 'goal-2'`,
        );
        // Dismissed at triage: an observation to nobody.
        yield* raw(
          path,
          `INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
             operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
             tested_claim, result_line, input, requests, observation_id, status, cause,
             verdict_reason, decided_by, created_at, updated_at, subject)
           VALUES ('tri-a1', ?, 'intent-a', 'att-intent-a', 'k-a1', 'op', 'sc', 'ses', 'w', 'h',
             'ck', 'c', 'rl', '{}', '[]', ?, 'dismissed', NULL, 'no', 'triager', 1, 1,
             'observation')`,
          T,
          recorded["intent-a"]?.[1],
        );
        // Its first is contested: checked valid, its attempt's result dismissed over it.
        for (const [id, subject, status, dismissal] of [
          ["tri-a0", "observation", "valid", null],
          ["tri-a0r", "result", "dismissed", 1],
        ] as const)
          yield* raw(
            path,
            `INSERT INTO observation_triage (id, target_id, intent_id, attempt_id, operation_key,
               operation_id, caller_scope, harness_session_id, worker_id, request_hash, claim_key,
               tested_claim, result_line, input, requests, observation_id, status, cause,
               verdict_reason, decided_by, created_at, updated_at, subject, dismissal)
             VALUES (?, ?, 'intent-a', 'att-intent-a', ?, 'op', 'sc', 'ses', 'w', 'h', ?, 'c',
               'rl', '{}', '[{"caidoId":"7001","kind":"sent"}]', ?, ?, NULL, 'Own note.',
               'triager', 2, 2, ?, ?)`,
            id,
            T,
            id,
            id,
            recorded["intent-a"]?.[0],
            status,
            subject,
            dismissal,
          );
        const first = yield* store.findingDetail(T, "F-1");
        yield* openRound(store, "rnd-1");
        yield* store.updateFinding(round("rnd-1"), {
          operationId: "op-u1",
          findingId: "F-1",
          baseRevision: 1,
          observationIds: [
            ...(first?.shown.observationIds ?? []),
            recorded["intent-c"]?.[1] ?? "",
          ],
          whatChanged: "One more observation.",
        });
        return {
          recorded,
          first,
          second: yield* store.findingDetail(T, "F-1"),
        };
      }),
    );
    const listed = (detail: typeof read.first) =>
      detail?.builtOn.map((each) => ({
        intentId: each.intentId,
        linked: each.linked,
        goal: [each.goalId, each.goalStatus, each.goalEndedAt],
        observations: each.observations.map((one) => one.observationId),
      }));
    const { recorded } = read;
    const linked = [
      {
        intentId: "intent-b",
        linked: true,
        goal: ["goal-2", "completed_met", 777],
        observations: recorded["intent-b"],
      },
      {
        intentId: "intent-a",
        linked: true,
        goal: [GOAL, "running", null],
        observations: recorded["intent-a"]?.slice(0, 1),
      },
    ];
    // The finding intent itself is not one of them: it has its own column.
    expect(listed(read.first)).toEqual(linked as never);
    expect(listed(read.second)).toEqual([
      ...linked,
      {
        intentId: "intent-c",
        linked: false,
        goal: [GOAL, "running", null],
        observations: [recorded["intent-c"]?.[1]],
      },
    ] as never);
    // The contested mark goes with an observation into its intent's card (R1-L5).
    expect(
      read.first?.builtOn.flatMap((each) =>
        each.observations.map((one) => one.contested?.requestIds),
      ),
    ).toEqual([undefined, ["7001"]]);
    expect(read.first?.intent).toMatchObject({
      intentId: INTENT,
      goalEndedAt: null,
    });
    expect(read.first?.intent.createdAt).toBeGreaterThan(0);
  });
});

describe("update_finding: the revision moves only on report-relevant content", () => {
  const update = (
    store: Store,
    over: Partial<Parameters<Store["updateFinding"]>[1]> = {},
    caller: RoundCaller = round("rnd-1"),
  ) =>
    store.updateFinding(caller, {
      operationId: "op-u1",
      findingId: "F-1",
      baseRevision: 1,
      limitations: "Only issued invoices are returned; drafts answer 404.",
      whatChanged: "Limitation added from obs-2.",
      ...over,
    });

  test("a change makes revision 2, written by the planner with its round; a no-op makes none; a replay answers the first call", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* openRound(store, "rnd-1");
        const first = yield* update(store);
        const replay = yield* update(store);
        const noop = yield* update(store, {
          operationId: "op-u2",
          baseRevision: 2,
          whatChanged: "Nothing new.",
        });
        const detail = yield* store.findingDetail(T, "F-1");
        const old = yield* store.findingDetail(T, "F-1", 1);
        return {
          first,
          replay,
          noop,
          detail,
          old: old?.shown,
          events: yield* findingEvents(store),
        };
      }),
    );
    expect(read.first).toEqual({
      findingId: "F-1",
      revision: 2,
      changed: true,
      replayed: false,
    });
    expect(read.replay).toEqual({ ...read.first, replayed: true });
    expect(read.noop).toEqual({
      findingId: "F-1",
      revision: 2,
      changed: false,
      replayed: false,
    });
    expect(read.detail?.finding.revision).toBe(2);
    expect(read.detail?.shown).toMatchObject({
      revision: 2,
      claim: CLAIM,
      limitations: "Only issued invoices are returned; drafts answer 404.",
      author: "planner",
      roundId: "rnd-1",
      harnessSessionId: "ses_rnd-1",
      whatChanged: "Limitation added from obs-2.",
    });
    expect(read.detail?.history.map((each) => each.revision)).toEqual([2, 1]);
    // The old revision opens as it was.
    expect(read.old).toMatchObject({ revision: 1, limitations: LIMITATIONS });
    expect(read.events).toEqual(["finding.stored:F-1", "finding.updated:F-1"]);
  });

  test("a base revision that is not current is refused naming the current one, and nothing is overwritten", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* openRound(store, "rnd-1");
        yield* update(store);
        const stale = yield* refusalOf(
          update(store, {
            operationId: "op-u3",
            baseRevision: 1,
            limitations: "Something else.",
          }),
        );
        return { stale, detail: yield* store.findingDetail(T, "F-1") };
      }),
    );
    expect(read.stale.reason).toBe("base_revision");
    expect(read.stale.current).toBe(2);
    expect(read.stale.detail).toContain("is at revision 2");
    expect(read.stale.detail).toContain("nothing was recorded");
    expect(read.stale.detail).toContain('read_finding("F-1")');
    expect(read.detail?.finding.revision).toBe(2);
    expect(read.detail?.shown.limitations).toBe(
      "Only issued invoices are returned; drafts answer 404.",
    );
  });

  test("every other refusal says what was wrong and records nothing", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { observationId } = yield* confirmRun(store, path, {
          attemptId: "att-1",
        });
        yield* openRound(store, "rnd-1");
        const conflictFirst = yield* update(store, { operationId: "op-c" });
        const conflict = yield* refusalOf(
          update(store, {
            operationId: "op-c",
            baseRevision: 2,
            limitations: "Different.",
          }),
        );
        const unknown = yield* refusalOf(
          update(store, { operationId: "op-x", findingId: "F-9" }),
        );
        const badObservation = yield* refusalOf(
          update(store, {
            operationId: "op-o",
            baseRevision: 2,
            observationIds: [observationId, "obs-nope"],
          }),
        );
        const badEvidence = yield* refusalOf(
          update(store, {
            operationId: "op-e",
            baseRevision: 2,
            evidenceIds: ["5010", "9999"],
          }),
        );
        const emptyObservations = yield* refusalOf(
          update(store, {
            operationId: "op-eo",
            baseRevision: 2,
            observationIds: [],
          }),
        );
        const emptyEvidence = yield* refusalOf(
          update(store, {
            operationId: "op-ee",
            baseRevision: 2,
            evidenceIds: [],
          }),
        );
        const blank = yield* refusalOf(
          update(store, {
            operationId: "op-b",
            baseRevision: 2,
            claim: "   ",
          }),
        );
        const noWhat = yield* refusalOf(
          update(store, {
            operationId: "op-w",
            baseRevision: 2,
            impact: "Reads totals.",
            whatChanged: " ",
          }),
        );
        const superseded = yield* refusalOf(
          update(
            store,
            { operationId: "op-f", baseRevision: 2, impact: "X." },
            round("rnd-1", 7),
          ),
        );
        const elsewhere = yield* refusalOf(
          update(
            store,
            { operationId: "op-r", baseRevision: 2, impact: "X." },
            round("rnd-nope"),
          ),
        );
        yield* store.withdrawFinding(T, "F-1", "A duplicate of F-0.");
        const withdrawn = yield* refusalOf(
          update(store, {
            operationId: "op-wd",
            baseRevision: 2,
            impact: "Reads totals.",
          }),
        );
        return {
          conflictFirst,
          conflict,
          unknown,
          badObservation,
          badEvidence,
          emptyObservations,
          emptyEvidence,
          blank,
          noWhat,
          superseded,
          elsewhere,
          withdrawn,
          detail: yield* store.findingDetail(T, "F-1"),
        };
      }),
    );
    expect(read.conflictFirst.revision).toBe(2);
    expect(read.conflict.reason).toBe("conflict");
    expect(read.unknown.reason).toBe("unknown_finding");
    expect(read.unknown.detail).toContain("list_findings");
    expect(read.badObservation.reason).toBe("unknown_ids");
    expect(read.badObservation.detail).toContain("obs-nope");
    expect(read.badEvidence.reason).toBe("unknown_ids");
    expect(read.badEvidence.detail).toContain("9999");
    expect(read.badEvidence.detail).not.toContain("5010,");
    expect(read.emptyObservations.reason).toBe("invalid");
    // As an empty observation list is (L6): a finding cites at least one request.
    expect(read.emptyEvidence.reason).toBe("invalid");
    expect(read.emptyEvidence.detail).toContain("evidence_ids is empty");
    expect(read.blank.reason).toBe("invalid");
    expect(read.noWhat.reason).toBe("invalid");
    expect(read.superseded.reason).toBe("stale");
    expect(read.elsewhere.reason).toBe("unauthorized");
    // What to do instead, not only what was wrong (n7).
    expect(read.elsewhere.detail).toContain("leave the update to that round");
    expect(read.withdrawn.reason).toBe("withdrawn");
    expect(read.withdrawn.detail).toContain("A duplicate of F-0.");
    for (const each of [
      read.conflict,
      read.unknown,
      read.badObservation,
      read.badEvidence,
      read.emptyObservations,
      read.emptyEvidence,
      read.blank,
      read.noWhat,
      read.superseded,
      read.elsewhere,
      read.withdrawn,
    ])
      expect(each.detail.toLowerCase()).toContain("nothing was recorded");
    // Only the first update made a revision.
    expect(read.detail?.finding.revision).toBe(2);
    expect(read.detail?.history.map((each) => each.revision)).toEqual([2, 1]);
  });

  test("ids are compared as sets: the same observations and requests in another order make no revision (F6a review 1, L6)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { observationId } = yield* confirmRun(store, path, {
          attemptId: "att-1",
          caidoIds: ["5010", "5012"],
        });
        yield* openRound(store, "rnd-1");
        const reordered = yield* update(store, {
          operationId: "op-r1",
          limitations: undefined,
          observationIds: [observationId],
          evidenceIds: ["5012", "5010"],
          whatChanged: "Evidence listed again.",
        });
        const dropped = yield* update(store, {
          operationId: "op-r2",
          limitations: undefined,
          evidenceIds: ["5012"],
          whatChanged: "Only 5012 shows the other account's invoice.",
        });
        const detail = yield* store.findingDetail(T, "F-1");
        return { reordered, dropped, detail };
      }),
    );
    expect(read.reordered).toEqual({
      findingId: "F-1",
      revision: 1,
      changed: false,
      replayed: false,
    });
    // A real change still is one, and keeps the order it was sent in.
    expect(read.dropped.revision).toBe(2);
    expect(read.detail?.shown.evidenceIds).toEqual(["5012"]);
    expect(read.detail?.history.map((each) => each.revision)).toEqual([2, 1]);
  });

  test("a different set of the same size is a change: it makes a revision (F6a review 2, L3)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, {
          attemptId: "att-1",
          caidoIds: ["5010", "5012", "5020"],
        });
        yield* openRound(store, "rnd-1");
        const narrowed = yield* update(store, {
          operationId: "op-s1",
          limitations: undefined,
          evidenceIds: ["5010", "5012"],
          whatChanged: "5020 shows nothing of the claim.",
        });
        const swapped = yield* update(store, {
          operationId: "op-s2",
          baseRevision: 2,
          limitations: undefined,
          evidenceIds: ["5010", "5020"],
          whatChanged: "5020 shows it after all; 5012 does not.",
        });
        const detail = yield* store.findingDetail(T, "F-1");
        return { narrowed, swapped, detail };
      }),
    );
    expect(read.narrowed.revision).toBe(2);
    // Two ids before, two ids after, not the same two: a revision.
    expect(read.swapped).toEqual({
      findingId: "F-1",
      revision: 3,
      changed: true,
      replayed: false,
    });
    expect(read.detail?.shown.evidenceIds).toEqual(["5010", "5020"]);
  });

  test("a round that has settled may not update", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* openRound(store, "rnd-1");
        yield* store.settleRound("rnd-1", "settled", { _tag: "supervisor" });
        return yield* refusalOf(update(store));
      }),
    );
    expect(read.reason).toBe("stale");
  });
});

describe("withdrawal and the report's state", () => {
  test("withdrawal is not a revision and leaves a current report current; a revision makes it stale; no un-withdraw", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* store.recordReport({
          findingId: "F-1",
          sourceRevision: 1,
          content: "## Report\nBody.",
        });
        const fresh = (yield* store.findingSummaries(T))[0]?.report;
        yield* openRound(store, "rnd-1");
        yield* store.updateFinding(round("rnd-1"), {
          operationId: "op-u1",
          findingId: "F-1",
          baseRevision: 1,
          impact: "Reads another account's totals.",
          whatChanged: "Impact written.",
        });
        const stale = (yield* store.findingSummaries(T))[0]?.report;
        // A stale report nobody flagged needs nobody: nothing can regenerate it yet (W1).
        const staleView = yield* store.findingsForTarget(T);
        yield* store.recordReport({
          findingId: "F-1",
          sourceRevision: 2,
          content: "## Report v2",
          needsOperator: true,
          reviewNotes: "Returned three times.",
        });
        const flagged = yield* store.findingsForTarget(T);
        const blank = yield* refusalOf(store.withdrawFinding(T, "F-1", "  "));
        yield* store.withdrawFinding(T, "F-1", "Known issue #4502.");
        const twice = yield* refusalOf(
          store.withdrawFinding(T, "F-1", "Again."),
        );
        const unknown = yield* refusalOf(
          store.withdrawFinding(T, "F-7", "Why."),
        );
        const after = yield* store.findingsForTarget(T);
        const detail = yield* store.findingDetail(T, "F-1");
        return {
          fresh,
          stale,
          staleView,
          flagged,
          blank,
          twice,
          unknown,
          after,
          detail,
          events: yield* findingEvents(store),
        };
      }),
    );
    expect(read.fresh).toEqual({
      state: "current",
      sourceRevision: 1,
      needsOperator: false,
    });
    expect(read.stale).toEqual({
      state: "stale",
      sourceRevision: 1,
      needsOperator: false,
    });
    expect(read.staleView.needsYou).toBe(0);
    expect(read.flagged.needsYou).toBe(1);
    expect(read.flagged.findings[0]?.report).toEqual({
      state: "current",
      sourceRevision: 2,
      needsOperator: true,
    });
    expect(read.blank.reason).toBe("invalid");
    expect(read.twice.reason).toBe("withdrawn");
    expect(read.unknown.reason).toBe("unknown_finding");
    // Withdrawn: the revision and the report's state are as they were; a withdrawn
    // finding needs nobody.
    expect(read.after.needsYou).toBe(0);
    expect(read.after.findings[0]).toMatchObject({
      revision: 2,
      withdrawReason: "Known issue #4502.",
      report: { state: "current", sourceRevision: 2 },
    });
    expect(read.after.findings[0]?.withdrawnAt).not.toBeNull();
    expect(read.detail?.history.map((each) => each.revision)).toEqual([2, 1]);
    expect(read.detail?.report).toMatchObject({
      sourceRevision: 2,
      content: "## Report v2",
      needsOperator: true,
      reviewNotes: "Returned three times.",
    });
    expect(read.events).toEqual([
      "finding.stored:F-1",
      "finding.updated:F-1",
      "finding.withdrawn:F-1",
    ]);
  });

  test("the page lists what needs the operator first, then newest; the detail carries markers with the confirming worker's results", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* confirmRun(store, path, { attemptId: "att-1" });
        yield* raw(
          path,
          `INSERT INTO finding_intent_markers (intent_id, position, kind, text) VALUES
             (?, 0, 'present', 'alice reads bob''s invoice'),
             (?, 1, 'absent', 'a 403'),
             (?, 2, 'negative_control', 'alice reads her own')`,
          "intent-2",
          "intent-2",
          "intent-2",
        );
        yield* confirmRun(store, path, {
          attemptId: "att-2",
          intentId: "intent-2",
        });
        // Each marker's own requests; the report gave none for the absent one.
        yield* raw(
          path,
          `UPDATE report_submissions SET marker_results = ? WHERE intent_id = 'intent-2'`,
          JSON.stringify([
            { marker: "N1", result: "observed", requestIds: ["5010", "5011"] },
            { marker: "P1", result: "observed", requestIds: ["5012"] },
            { marker: "A1", result: "not_observed" },
          ]),
        );
        yield* confirmRun(store, path, {
          attemptId: "att-3",
          intentId: "intent-3",
        });
        yield* store.recordReport({
          findingId: "F-1",
          sourceRevision: 1,
          content: "Flagged.",
          needsOperator: true,
        });
        return {
          page: yield* store.findingsForTarget(T),
          detail: yield* store.findingDetail(T, "F-2"),
          noRevision: yield* store.findingDetail(T, "F-2", 9),
          otherTarget: yield* store.findingDetail("other", "F-2"),
        };
      }),
    );
    expect(read.page.findings.map((each) => each.findingId)).toEqual([
      "F-1",
      "F-3",
      "F-2",
    ]);
    expect(read.page.needsYou).toBe(1);
    expect(read.detail?.markers).toEqual([
      {
        kind: "present",
        text: "alice reads bob's invoice",
        result: "observed",
        note: "req 5012",
        requestIds: ["5012"],
      },
      {
        kind: "absent",
        text: "a 403",
        result: null,
        note: null,
        requestIds: [],
      },
      {
        kind: "negative_control",
        text: "alice reads her own",
        result: "observed",
        note: null,
        requestIds: ["5010", "5011"],
      },
    ]);
    expect(read.detail?.attempts).toEqual([
      expect.objectContaining({
        attemptId: "att-2",
        number: 1,
        verdict: "positive",
        worker: "pi-main · gpt-5.6-luna",
      }),
    ]);
    expect(read.noRevision).toBeUndefined();
    expect(read.otherTarget).toBeUndefined();
  });
});
