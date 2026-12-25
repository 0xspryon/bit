/**
 * A worker's reports and their review against a real SQLite file (findings loop F6b-1):
 * every statement of `reportStore.ts` — the submission and its receipt, its refusals, each
 * move of the pipeline and each count, acceptance storing revision 1 of a finding with its
 * report, the operator's decisions, and what a restart and the worker read.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reportNoIdentityRequestRefusal } from "@bit/contracts";
import { Effect } from "effect";

import { multiCaseInput } from "./fixtures";
import {
  sentBackCounts,
  type CountedReport,
  type ReportSubmitInput,
} from "./reportStore";
import { ObservationStore, callerScopeOf, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const newDatabasePath = () =>
  join(mkdtempSync(join(tmpdir(), "bit-report-store-")), "hunt.sqlite");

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

/** The refusal's reason and detail, or "ok". */
const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? { reason: "ok", detail: "" }
      : {
          reason: (result.failure as { reason?: string }).reason ?? "failed",
          detail: (result.failure as { detail?: string }).detail ?? "",
        },
  );

const T = "acme";
const HOST = { callerScope: `${T}/operator`, targetId: T };
const GOAL = "goal-1";
const INTENT = "intent-1";
const CLAIM =
  "GET /api/v2/invoices/{id} returns another account's invoice to a signed-in customer.";
const PROOFS = (findingId: string) => `/work/acme/findings/${findingId}/proofs`;

const sqlOn = <A>(path: string, use: (db: Database) => A) =>
  Effect.sync(() => {
    const db = new Database(path);
    try {
      return use(db);
    } finally {
      db.close();
    }
  });
const raw = (path: string, statement: string, ...values: unknown[]) =>
  sqlOn(path, (db) => {
    db.query(statement).run(...(values as never[]));
  });
const rows = <A>(path: string, statement: string, ...values: unknown[]) =>
  sqlOn(path, (db) => db.query(statement).all(...(values as never[])) as A[]);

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

/**
 * A finding intent with two markers — P1 present, N1 its negative control — claimed by
 * `attemptId`, which recorded a positive citing requests 5010 and 5012.
 */
const working = (
  store: Store,
  path: string,
  attemptId: string,
  over: { kind?: string; positive?: boolean; continues?: string } = {},
) =>
  Effect.gen(function* () {
    yield* store.seedAttempt({
      targetId: T,
      goalId: GOAL,
      goal: "Account isolation",
      intentId: INTENT,
      question: CLAIM,
      attemptId,
      workerId: "worker-1",
      harnessInstanceId: "pi-main",
      providerId: "openai",
      modelId: "gpt-5.6-luna",
      modelOptions: null,
      harnessSessionId: `ses_${attemptId}`,
      chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
    });
    if (over.continues === undefined) {
      yield* raw(
        path,
        `UPDATE intents SET kind = ? WHERE id = ?`,
        over.kind ?? "finding",
        INTENT,
      );
      yield* raw(
        path,
        `INSERT OR IGNORE INTO finding_intent_markers (intent_id, position, kind, text)
         VALUES (?, 0, 'present', 'The response holds the other account''s invoice'),
                (?, 1, 'negative_control', 'The owner reads their own invoice')`,
        INTENT,
        INTENT,
      );
      yield* store.claimIntent(HOST, INTENT, attemptId);
    } else {
      yield* raw(
        path,
        `UPDATE attempts SET continues_attempt_id = ? WHERE id = ?`,
        over.continues,
        attemptId,
      );
    }
    if (over.positive !== false)
      yield* store.recordObservation(
        callerFor(attemptId),
        multiCaseInput({
          operationId: `op-${attemptId}`,
          outcome: "positive",
          requests: [
            { caidoId: "5010", kind: "sent" as const, identifies: "fixed" },
            { caidoId: "5012", kind: "sent" as const },
          ],
        }),
      );
  });

const reportInput = (
  operationId: string,
  over: Partial<ReportSubmitInput> = {},
): ReportSubmitInput => ({
  operationId,
  claim: "Customer B reads customer A's invoice by its id.",
  impact: "Any signed-in customer reads every other customer's invoices.",
  limitations: "Only GET was tried; writes were not.",
  markerResults: [
    { marker: "P1", result: "observed", requestIds: ["5012"] },
    { marker: "N1", result: "observed", requestIds: ["5010"] },
  ],
  citedRequests: ["5010", "5012"],
  reportBody: "## Steps\n\n1. As B, GET /api/v2/invoices/A-1 (5012).",
  proofPaths: ["proofs/5012.txt"],
  ...over,
});

let reportNumber = 0;
const submit = (
  store: Store,
  attemptId: string,
  operationId: string,
  over: Partial<ReportSubmitInput> = {},
) => {
  reportNumber += 1;
  return store.beginReport(
    callerFor(attemptId),
    reportInput(operationId, over),
    {
      reportId: `rpt_${String(reportNumber)}`,
      snapshotFolder: `/fleet/acme/reports/rpt_${String(reportNumber)}`,
      proofFiles: ["5012.txt"],
      harnessSessionId: `ses_${attemptId}`,
    },
  );
};

let runNumber = 0;
/** One run of a stage that gives `verdict` (or none), closed and settled. */
const run = (
  store: Store,
  reportId: string,
  stage: "triage" | "review",
  verdict:
    | {
        verdict: "valid" | "dismissed" | "accepted" | "returned";
        reason: string;
      }
    | { verdict: "couldnt_check"; reason: string; cause: string }
    | null,
) =>
  Effect.gen(function* () {
    runNumber += 1;
    const runId = `rr-${String(runNumber)}`;
    yield* store.startReportRun({
      runId,
      reportId,
      stage,
      trigger: "submit",
      definitionId: stage === "triage" ? "triager" : "report-reviewer",
      harnessSessionId: `ses_${runId}`,
      instanceId: "pi-main",
      driver: "pi",
      permissions: "preapproved",
      providerId: "zai",
      modelId: "glm-5.3",
      model: "glm-5.3",
      thinking: null,
    });
    if (verdict !== null)
      yield* store.recordReportRunVerdict({
        runId,
        reportId,
        verdict: verdict.verdict,
        reason: verdict.reason,
        cause: "cause" in verdict ? verdict.cause : null,
      });
    yield* store.finishReportRun(
      runId,
      verdict === null
        ? { cause: "no_verdict", reason: "It ended without a verdict." }
        : undefined,
    );
    return yield* store.settleReportRun(runId, PROOFS);
  });

const VALID = { verdict: "valid", reason: "5012 shows A's invoice." } as const;
const ACCEPTED = { verdict: "accepted", reason: "" } as const;
const returned = (notes: string) =>
  ({ verdict: "returned", reason: notes }) as const;

describe("submit_report: the receipt", () => {
  test("a report is received at once; the same operation id answers the same receipt, other content under it is a conflict", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const first = yield* submit(store, "att-1", "op-r1");
        const again = yield* submit(store, "att-1", "op-r1");
        const changed = yield* refusalOf(
          submit(store, "att-1", "op-r1", { claim: "Something else." }),
        );
        const stored = yield* store.report(first.reportId);
        const events = yield* rows<{ kind: string }>(
          path,
          `SELECT kind FROM events WHERE subject_id = ?`,
          first.reportId,
        );
        return { first, again, changed, stored, events };
      }),
    );
    expect(read.first).toEqual({
      reportId: read.first.reportId,
      state: "received",
      replayed: false,
    });
    expect(read.again).toEqual({
      reportId: read.first.reportId,
      state: "received",
      replayed: true,
    });
    expect(read.changed.reason).toBe("conflict");
    expect(read.stored?.state).toBe("received");
    expect(read.stored?.sessionAttemptId).toBe("att-1");
    expect(read.stored?.citedRequests).toEqual(["5010", "5012"]);
    expect(read.stored?.proofFiles).toEqual(["5012.txt"]);
    expect(read.stored?.markerResults).toEqual(reportInput("x").markerResults);
    expect(read.events.map((each) => each.kind)).toEqual(["report.submitted"]);
  });

  test("a second report while the first is under review is refused naming it; a resubmission after a verdict takes a new id", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const first = yield* submit(store, "att-1", "op-r1");
        const meanwhile = yield* refusalOf(submit(store, "att-1", "op-r2"));
        yield* run(store, first.reportId, "triage", VALID);
        yield* run(
          store,
          first.reportId,
          "review",
          returned("No proof of B's session."),
        );
        const second = yield* submit(store, "att-1", "op-r2");
        return { first, meanwhile, second };
      }),
    );
    expect(read.meanwhile.reason).toBe("in_flight");
    expect(read.meanwhile.detail).toContain(read.first.reportId);
    expect(read.second.reportId).not.toBe(read.first.reportId);
    expect(read.second.replayed).toBe(false);
  });
});

describe("submit_report: what it refuses, writing nothing", () => {
  const refusals = async (
    over: { kind?: string; positive?: boolean },
    input: Partial<ReportSubmitInput>,
  ) => {
    const path = newDatabasePath();
    return onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1", over);
        const refused = yield* refusalOf(
          submit(store, "att-1", "op-r1", input),
        );
        const stored = yield* rows<{ n: number }>(
          path,
          `SELECT COUNT(*) AS n FROM report_submissions`,
        );
        return { ...refused, stored: stored[0]?.n };
      }),
    );
  };

  test("not a finding intent", async () => {
    const read = await refusals({ kind: "exploration" }, {});
    expect(read).toMatchObject({ reason: "not_finding", stored: 0 });
  });

  test("a blank field, an empty body, no cited request", async () => {
    expect(await refusals({}, { impact: "  " })).toMatchObject({
      reason: "invalid",
      stored: 0,
    });
    expect((await refusals({}, { reportBody: "" })).detail).toContain(
      "report_body is empty",
    );
    expect((await refusals({}, { citedRequests: [] })).detail).toContain(
      "cited_requests is empty",
    );
  });

  test("markers: one it does not declare, one twice, one missing, no present marker observed, a request it does not cite", async () => {
    const unknown = await refusals(
      {},
      {
        markerResults: [
          { marker: "P1", result: "observed", requestIds: ["5012"] },
          { marker: "N1", result: "observed", requestIds: ["5010"] },
          { marker: "P7", result: "observed", requestIds: ["5012"] },
        ],
      },
    );
    expect(unknown.detail).toContain("'P7', which is not a marker");
    const twice = await refusals(
      {},
      {
        markerResults: [
          { marker: "P1", result: "observed", requestIds: ["5012"] },
          { marker: "P1", result: "observed", requestIds: ["5012"] },
        ],
      },
    );
    expect(twice.detail).toContain("P1 twice");
    const missing = await refusals(
      {},
      {
        markerResults: [
          { marker: "P1", result: "observed", requestIds: ["5012"] },
        ],
      },
    );
    expect(missing.detail).toContain("no entry for N1");
    const unseen = await refusals(
      {},
      {
        markerResults: [
          { marker: "P1", result: "not_observed", requestIds: ["5012"] },
          { marker: "N1", result: "observed", requestIds: ["5010"] },
        ],
      },
    );
    expect(unseen.detail).toContain("no present marker is 'observed'");
    const bare = await refusals(
      {},
      {
        markerResults: [
          { marker: "P1", result: "observed", requestIds: [] },
          { marker: "N1", result: "not_checked", requestIds: [] },
        ],
      },
    );
    expect(bare.detail).toContain("P1 is 'observed' and names no request_ids");
    const uncited = await refusals(
      {},
      {
        citedRequests: ["5010"],
      },
    );
    expect(uncited.detail).toContain(
      "P1 names request 5012, which cited_requests does not list",
    );
    for (const each of [unknown, twice, missing, unseen, bare, uncited])
      expect(each).toMatchObject({ reason: "invalid", stored: 0 });
  });

  test("a cited request none of its observations stored", async () => {
    const read = await refusals(
      {},
      {
        citedRequests: ["5010", "5012", "9999"],
      },
    );
    expect(read.reason).toBe("invalid");
    expect(read.detail).toContain("cited_requests names 9999");
    expect(read.detail).toContain("5010, 5012");
  });

  test("no counted positive observation", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1", { positive: false });
        // The requests are stored by a negative, so the request check passes.
        yield* store.recordObservation(
          callerFor("att-1"),
          multiCaseInput({
            operationId: "op-neg",
            outcome: "negative",
            requests: [
              { caidoId: "5010", kind: "sent" as const },
              { caidoId: "5012", kind: "sent" as const },
            ],
          }),
        );
        return yield* refusalOf(submit(store, "att-1", "op-r1"));
      }),
    );
    expect(read.reason).toBe("invalid");
    expect(read.detail).toContain("you have recorded none that counts");
  });

  test("a positive it rests on whose authenticated actor has no cited identity request; the mark its observation made is named to cite (Follow-ups M, item 1)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1", { positive: false });
        yield* store.recordObservation(
          callerFor("att-1"),
          multiCaseInput({
            operationId: "op-untied",
            outcome: "positive",
            requests: [
              { caidoId: "5010", kind: "sent" as const },
              { caidoId: "5012", kind: "sent" as const },
            ],
          }),
        );
        const untied = yield* refusalOf(submit(store, "att-1", "op-r1"));
        // A later observation marks 6100 as fixed's identity request; the report cites
        // only 5010 and 5012 and is told to add it.
        yield* store.recordObservation(
          callerFor("att-1"),
          multiCaseInput({
            operationId: "op-me",
            outcome: "negative",
            requests: [
              { caidoId: "6100", kind: "sent" as const, identifies: "fixed" },
            ],
          }),
        );
        const uncited = yield* refusalOf(submit(store, "att-1", "op-r2"));
        const cited = yield* refusalOf(
          submit(store, "att-1", "op-r3", {
            citedRequests: ["5010", "5012", "6100"],
          }),
        );
        const stored = yield* rows<{ identities: string | null }>(
          path,
          `SELECT identities FROM report_submissions`,
        );
        return { untied, uncited, cited, stored };
      }),
    );
    const gaps = [
      { id: "fixed", account: "alice" },
      { id: "rotated", account: "alice" },
    ];
    expect(read.untied).toEqual({
      reason: "invalid",
      detail: reportNoIdentityRequestRefusal(gaps, []),
    });
    expect(read.untied.detail).toContain("no_identity_endpoint");
    expect(read.uncited.detail).toBe(
      reportNoIdentityRequestRefusal(gaps, [
        { caidoId: "6100", actorId: "fixed", account: "alice" },
      ]),
    );
    expect(read.uncited.detail).toContain(
      "Your observations marked request 6100 as identifying fixed: add it to cited_requests.",
    );
    expect(read.cited.reason).toBe("ok");
    expect(read.stored.map((row) => row.identities)).toEqual([
      JSON.stringify([{ caidoId: "6100", actorId: "fixed", account: "alice" }]),
    ]);
  });

  test("a worker whose attempt ended, or whose fence moved, writes nothing", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        yield* raw(path, `UPDATE attempts SET end_at = 5 WHERE id = 'att-1'`);
        const ended = yield* refusalOf(submit(store, "att-1", "op-r1"));
        yield* raw(
          path,
          `UPDATE attempts SET end_at = NULL, write_fence = 1 WHERE id = 'att-1'`,
        );
        const fenced = yield* refusalOf(submit(store, "att-1", "op-r2"));
        return { ended, fenced };
      }),
    );
    expect(read.ended.reason).toBe("stale");
    expect(read.fenced.reason).toBe("stale");
  });
});

describe("the pipeline: each move", () => {
  test("received → triaging → reviewing → accepted stores revision 1 and its report in one go; its proofs are due", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-r1");
        const triaged = yield* run(store, reportId, "triage", VALID);
        const reviewed = yield* run(store, reportId, "review", {
          verdict: "accepted",
          reason: "Every claim has its proof.",
        });
        const detail = yield* store.findingDetail(T, "F-1");
        const due = yield* store.findingsMissingProofs(T);
        yield* store.markProofsCopied("F-1");
        const after = yield* store.findingsMissingProofs(T);
        const finding = yield* rows<{
          source_report_id: string;
          proofs_folder: string;
          source_attempt_id: string;
        }>(
          path,
          `SELECT source_report_id, proofs_folder, source_attempt_id FROM findings`,
        );
        const events = yield* rows<{ kind: string }>(
          path,
          `SELECT kind FROM events WHERE subject_id IN (?, 'F-1') ORDER BY sequence`,
          reportId,
        );
        const stored = yield* store.report(reportId);
        const runs = yield* store.reportRuns(reportId);
        return {
          reportId,
          triaged,
          reviewed,
          detail,
          due,
          after,
          finding,
          events,
          stored,
          runs,
        };
      }),
    );
    expect(read.triaged).toMatchObject({
      state: "reviewing",
      stage: "review",
      runAgain: true,
      moved: true,
    });
    expect(read.reviewed).toMatchObject({
      state: "accepted",
      findingId: "F-1",
      runAgain: false,
    });
    expect(read.detail?.shown).toMatchObject({
      revision: 1,
      claim: "Customer B reads customer A's invoice by its id.",
      impact: "Any signed-in customer reads every other customer's invoices.",
      limitations: "Only GET was tried; writes were not.",
      evidenceIds: ["5010", "5012"],
      author: "bit",
    });
    expect(read.detail?.shown.observationIds.length).toBe(1);
    expect(read.detail?.report).toMatchObject({
      sourceRevision: 1,
      content: reportInput("x").reportBody,
      reviewNotes: "Every claim has its proof.",
      needsOperator: false,
    });
    expect(read.finding).toEqual([
      {
        source_report_id: read.reportId,
        proofs_folder: PROOFS("F-1"),
        source_attempt_id: "att-1",
      },
    ]);
    expect(read.due).toEqual([
      {
        findingId: "F-1",
        reportId: read.reportId,
        proofsFolder: PROOFS("F-1"),
        snapshotFolder: read.stored?.snapshotFolder ?? "",
        proofFiles: ["5012.txt"],
      },
    ]);
    expect(read.after).toEqual([]);
    expect(read.events.map((each) => each.kind)).toEqual([
      "report.submitted",
      "report.triaging",
      "report.reviewing",
      "finding.stored",
      "report.accepted",
    ]);
    expect(read.stored).toMatchObject({
      state: "accepted",
      decidedBy: "reviewer",
      findingId: "F-1",
    });
    expect(
      read.runs.map((each) => [
        each.stage,
        each.number,
        each.verdict,
        each.permissions,
      ]),
    ).toEqual([
      ["triage", 1, "valid", "preapproved"],
      ["review", 1, "accepted", "preapproved"],
    ]);
  });

  test("a dismissal settles the report with the triager's reason; the third of a session refuses a fourth submission", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const moves = [];
        for (const op of ["op-1", "op-2", "op-3"]) {
          const { reportId } = yield* submit(store, "att-1", op);
          moves.push(
            yield* run(store, reportId, "triage", {
              verdict: "dismissed",
              reason: "5012 is the owner's own invoice.",
            }),
          );
        }
        const fourth = yield* refusalOf(submit(store, "att-1", "op-4"));
        const first = yield* store.report(moves[0]?.reportId ?? "");
        return { moves, fourth, first };
      }),
    );
    expect(read.moves.map((each) => each.state)).toEqual([
      "dismissed",
      "dismissed",
      "dismissed",
    ]);
    expect(read.first).toMatchObject({
      verdictReason: "5012 is the owner's own invoice.",
      decidedBy: "triager",
    });
    expect(read.fourth.reason).toBe("dismissed_out");
    expect(read.fourth.detail).toContain("triage_dismissed");
  });

  test("the third return of a session is stored accepted, flagged needs the operator, with the last notes; a resumed session counts on", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const r1 = yield* submit(store, "att-1", "op-1");
        yield* run(store, r1.reportId, "triage", VALID);
        const m1 = yield* run(
          store,
          r1.reportId,
          "review",
          returned("Notes 1."),
        );
        // The worker's session is reopened under a new attempt: the count carries on.
        yield* raw(
          path,
          `UPDATE attempts SET status = 'interrupted' WHERE id = 'att-1'`,
        );
        yield* raw(
          path,
          `UPDATE intents SET status = 'open' WHERE id = ?`,
          INTENT,
        );
        yield* working(store, path, "att-2", {
          continues: "att-1",
          positive: false,
        });
        yield* raw(
          path,
          `UPDATE intents SET status = 'claimed', claimed_by_attempt_id = 'att-2'
           WHERE id = ?`,
          INTENT,
        );
        const r2 = yield* submit(store, "att-2", "op-2");
        yield* run(store, r2.reportId, "triage", VALID);
        const m2 = yield* run(
          store,
          r2.reportId,
          "review",
          returned("Notes 2."),
        );
        const r3 = yield* submit(store, "att-2", "op-3");
        yield* run(store, r3.reportId, "triage", VALID);
        const context = yield* store.reportReviewContext(r3.reportId);
        const m3 = yield* run(
          store,
          r3.reportId,
          "review",
          returned("Notes 3."),
        );
        const detail = yield* store.findingDetail(T, "F-1");
        const third = yield* store.report(r3.reportId);
        const again = yield* refusalOf(submit(store, "att-2", "op-4"));
        return { m1, m2, m3, context, detail, third, again };
      }),
    );
    expect([read.m1.state, read.m2.state, read.m3.state]).toEqual([
      "returned",
      "returned",
      "accepted",
    ]);
    expect(read.context?.earlierReturns).toEqual(["Notes 1.", "Notes 2."]);
    expect(read.context?.intentClaim).toBe(CLAIM);
    expect([...(read.context?.markers.keys() ?? [])]).toEqual(["P1", "N1"]);
    expect(read.third).toMatchObject({
      state: "accepted",
      needsOperator: true,
      verdictReason: "Notes 3.",
      sessionAttemptId: "att-1",
    });
    expect(read.detail?.report).toMatchObject({
      reviewNotes: "Notes 3.",
      needsOperator: true,
    });
    expect(read.again.reason).toBe("already_accepted");
  });

  test("an operator's Return is none of the reviewer's three: the last return is the third the reviewer made, and every count says so (F6b-2 review 1, n5)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const r1 = yield* submit(store, "att-1", "op-1");
        yield* run(store, r1.reportId, "triage", VALID);
        const m1 = yield* run(store, r1.reportId, "review", returned("One."));
        // Its next report could not be reviewed, and the operator returned it. (A pause
        // before each submission: the count orders them by when they were submitted.)
        yield* Effect.sleep("3 millis");
        const r2 = yield* submit(store, "att-1", "op-2");
        yield* store.failReportStage(r2.reportId, "review", "No reviewer.");
        const byOperator = yield* store.decideReport(
          T,
          r2.reportId,
          { action: "return", notes: "Show B's session cookie." },
          PROOFS,
        );
        // The reviewer's second return is still a return, not the last.
        yield* Effect.sleep("3 millis");
        const r3 = yield* submit(store, "att-1", "op-3");
        yield* run(store, r3.reportId, "triage", VALID);
        const m3 = yield* run(store, r3.reportId, "review", returned("Two."));
        yield* Effect.sleep("3 millis");
        const r4 = yield* submit(store, "att-1", "op-4");
        yield* run(store, r4.reportId, "triage", VALID);
        const m4 = yield* run(store, r4.reportId, "review", returned("Three."));
        const reports = yield* store.reportsOfIntent(INTENT);
        const runs = yield* store.reportRunsOfTarget(T, 50);
        return { ids: [r1, r2, r3, r4], m1, byOperator, m3, m4, reports, runs };
      }),
    );
    expect([
      read.m1.state,
      read.byOperator.state,
      read.m3.state,
      read.m4.state,
    ]).toEqual(["returned", "returned", "returned", "accepted"]);
    const [r1 = "", r2 = "", r3 = "", r4 = ""] = read.ids.map(
      (each) => each.reportId,
    );
    const counts = sentBackCounts(read.reports);
    expect([r1, r2, r3, r4].map((id) => counts.get(id)?.count ?? null)).toEqual(
      [1, null, 2, 3],
    );
    // The check-session list reads the same numbers: a review run by its report's.
    expect(
      read.runs
        .filter((each) => each.run.stage === "review")
        .map((each) => [each.run.reportId, each.run.verdict, each.count])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      [r1, "returned", 1],
      [r3, "returned", 2],
      [r4, "returned", 3],
    ]);
  });

  test("the one count: per worker session, oldest first; reviewer returns and dismissals each their own; an operator's Return and an acceptance have none (F6b-2 review 1, L3, n5)", () => {
    const report = (
      reportId: string,
      sessionAttemptId: string,
      createdAt: number,
      state: CountedReport["state"],
      over: Partial<CountedReport> = {},
    ): CountedReport => ({
      reportId,
      sessionAttemptId,
      createdAt,
      state,
      decidedBy: state === "dismissed" ? "triager" : "reviewer",
      needsOperator: false,
      ...over,
    });
    // Two worker sessions on one intent, their reports interleaved in time and handed
    // over out of order.
    const counts = sentBackCounts([
      report("b-2", "att-b", 6, "returned"),
      report("a-1", "att-a", 1, "returned"),
      report("b-1", "att-b", 2, "returned"),
      report("a-2", "att-a", 3, "dismissed"),
      report("a-3", "att-a", 4, "returned", { decidedBy: "operator" }),
      report("a-4", "att-a", 5, "returned"),
      report("a-5", "att-a", 7, "dismissed"),
      // The last return of a session is stored accepted, flagged, and is still a return.
      report("a-6", "att-a", 8, "accepted", { needsOperator: true }),
      report("b-3", "att-b", 9, "accepted"),
      report("b-4", "att-b", 10, "reviewing", { decidedBy: null }),
      report("b-5", "att-b", 11, "review_failed", { decidedBy: null }),
    ]);
    expect(
      [...counts.entries()]
        .map(
          ([id, each]) =>
            `${id} ${String(each.count)}/${String(each.ofSession)}`,
        )
        .sort(),
    ).toEqual([
      "a-1 1/3",
      "a-2 1/2",
      "a-4 2/3",
      "a-5 2/2",
      "a-6 3/3",
      "b-1 1/2",
      "b-2 2/2",
    ]);
    // Two reports submitted in the same millisecond are placed by id, as the store orders
    // them.
    expect(
      sentBackCounts([
        report("r-b", "att-a", 1, "returned"),
        report("r-a", "att-a", 1, "returned"),
      ]).get("r-b")?.count,
    ).toBe(2);
    // Submission time comes first (F6b-2 review 2, L2 c): a report submitted earlier is the
    // earlier return, whatever its id sorts as.
    const byTime = sentBackCounts([
      report("r-a", "att-a", 2, "returned"),
      report("r-b", "att-a", 1, "returned"),
    ]);
    expect([byTime.get("r-b")?.count, byTime.get("r-a")?.count]).toEqual([
      1, 2,
    ]);
  });

  test("a triager that could not check fails the review at once, for the operator", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        const move = yield* run(store, reportId, "triage", {
          verdict: "couldnt_check",
          reason: "The proxy's tools are missing.",
          cause: "proxy_unreachable",
        });
        const waiting = yield* store.reviewFailedReports(T);
        const ofGoal = yield* store.reviewFailedReports(T, "other-goal");
        return { reportId, move, waiting, ofGoal };
      }),
    );
    expect(read.move).toMatchObject({
      state: "review_failed",
      stage: "triage",
    });
    expect(read.waiting).toEqual([
      expect.objectContaining({
        reportId: read.reportId,
        goalId: GOAL,
        intentId: INTENT,
        attemptId: "att-1",
        stage: "triage",
        failure:
          "The triager could not check the cited requests (proxy_unreachable): The proxy's tools are missing.",
      }),
    ]);
    expect(read.ofGoal).toEqual([]);
  });

  test("runs without a verdict count against their stage: the third fails the review; the count starts over in the next stage", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        const t1 = yield* run(store, reportId, "triage", null);
        const t2 = yield* run(store, reportId, "triage", null);
        const valid = yield* run(store, reportId, "triage", VALID);
        const r1 = yield* run(store, reportId, "review", null);
        const r2 = yield* run(store, reportId, "review", null);
        const r3 = yield* run(store, reportId, "review", null);
        const stored = yield* store.report(reportId);
        const waiting = yield* store.reviewFailedReports(T);
        // The operator's Re-run fails the same way: three more runs.
        yield* store.decideReport(T, reportId, { action: "rerun" }, PROOFS);
        for (let again = 0; again < 3; again += 1)
          yield* run(store, reportId, "review", null);
        const afterRerun = yield* store.reviewFailedReports(T);
        return { t1, t2, valid, r1, r2, r3, stored, waiting, afterRerun };
      }),
    );
    // The card is told every run of the stage that failed, not only the last three
    // (F6b-2 review 1, n11): after a Re-run that failed again, six did.
    expect(read.waiting[0]?.failedRuns.length).toBe(3);
    expect(read.afterRerun[0]).toMatchObject({
      stage: "review",
      failureKind: "no_verdict",
    });
    expect(read.afterRerun[0]?.failedRuns.length).toBe(6);
    expect(read.t1).toMatchObject({ state: "triaging", runAgain: true });
    expect(read.t2).toMatchObject({ state: "triaging", runAgain: true });
    expect(read.valid).toMatchObject({ state: "reviewing", runAgain: true });
    expect(read.r1).toMatchObject({ state: "reviewing", runAgain: true });
    expect(read.r2).toMatchObject({ state: "reviewing", runAgain: true });
    expect(read.r3).toMatchObject({
      state: "review_failed",
      stage: "review",
      runAgain: false,
    });
    expect(read.stored?.failure).toBe(
      "3 review runs ended without a verdict; the last: It ended without a verdict.",
    );
  });
});

describe("a run's verdict", () => {
  test("once, only while open, only of its stage; the report id must be its own", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* store.startReportRun({
          runId: "rr-x",
          reportId,
          stage: "triage",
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
        const busy = yield* refusalOf(
          store.startReportRun({
            runId: "rr-y",
            reportId,
            stage: "triage",
            trigger: "retry",
            definitionId: null,
            harnessSessionId: null,
            instanceId: null,
            driver: null,
            providerId: null,
            modelId: null,
            model: null,
            thinking: null,
          }),
        );
        const verdict = (
          v: "valid" | "accepted",
          id = reportId,
          reason = "Shown.",
        ) =>
          refusalOf(
            store.recordReportRunVerdict({
              runId: "rr-x",
              reportId: id,
              verdict: v,
              reason,
              cause: null,
            }),
          );
        const wrongStage = yield* verdict("accepted");
        const wrongReport = yield* verdict("valid", "rpt_other");
        const blank = yield* verdict("valid", reportId, "  ");
        const first = yield* store.recordReportRunVerdict({
          runId: "rr-x",
          reportId,
          verdict: "valid",
          reason: "Shown.",
          cause: null,
        });
        const second = yield* store.recordReportRunVerdict({
          runId: "rr-x",
          reportId,
          verdict: "valid",
          reason: "Other words.",
          cause: null,
        });
        yield* store.finishReportRun("rr-x");
        return { busy, wrongStage, wrongReport, blank, first, second };
      }),
    );
    expect(read.busy.reason).toBe("busy");
    expect(read.wrongStage.reason).toBe("invalid");
    expect(read.wrongReport.reason).toBe("invalid");
    expect(read.blank.reason).toBe("invalid");
    expect(read.first).toMatchObject({ verdict: "valid", replayed: false });
    expect(read.second).toMatchObject({
      verdict: "valid",
      reason: "Shown.",
      replayed: true,
    });
  });

  test("a closed run takes no verdict; a run the server stopped is closed without counting against its stage", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* store.startReportRun({
          runId: "rr-a",
          reportId,
          stage: "triage",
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
        const closed = yield* store.closeOpenReportRuns(T);
        const late = yield* refusalOf(
          store.recordReportRunVerdict({
            runId: "rr-a",
            reportId,
            verdict: "valid",
            reason: "Shown.",
            cause: null,
          }),
        );
        const inFlight = yield* store.reportsInFlight(T);
        const runs = yield* store.reportRuns(reportId);
        return { reportId, closed, late, inFlight, runs };
      }),
    );
    expect(read.closed).toEqual([read.reportId]);
    expect(read.late.reason).toBe("run_closed");
    expect(
      read.inFlight.map((each) => [
        each.reportId,
        each.state,
        each.stageFailures,
      ]),
    ).toEqual([[read.reportId, "triaging", 0]]);
    // Started without what it would run with: NULL, read by the dated rule (Follow-ups L).
    expect(read.runs[0]).toMatchObject({
      permissions: null,
      cause: "server_stopped",
      reason: "The server stopped while the check ran.",
    });
  });
});

describe("the operator's decision on a failed review", () => {
  const failed = (store: Store, path: string) =>
    Effect.gen(function* () {
      yield* working(store, path, "att-1");
      const { reportId } = yield* submit(store, "att-1", "op-1");
      yield* store.failReportStage(
        reportId,
        "triage",
        "No proxy tool for the triager to read the requests with.",
      );
      return reportId;
    });

  test("Re-run sends it back to its failed stage with the failures cleared", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const reportId = yield* failed(store, path);
        const move = yield* store.decideReport(
          T,
          reportId,
          { action: "rerun" },
          PROOFS,
        );
        const twice = yield* refusalOf(
          store.decideReport(T, reportId, { action: "rerun" }, PROOFS),
        );
        return { move, twice, stored: yield* store.report(reportId) };
      }),
    );
    expect(read.move).toMatchObject({
      state: "triaging",
      stage: "triage",
      runAgain: true,
    });
    expect(read.twice.reason).toBe("not_waiting");
    expect(read.stored).toMatchObject({ failure: null, stageFailures: 0 });
  });

  test("Accept stores the finding as the operator's; Return needs notes, and returns them", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const reportId = yield* failed(store, path);
        const noNotes = yield* refusalOf(
          store.decideReport(
            T,
            reportId,
            { action: "return", notes: " " },
            PROOFS,
          ),
        );
        const elsewhere = yield* refusalOf(
          store.decideReport("other", reportId, { action: "accept" }, PROOFS),
        );
        const accepted = yield* store.decideReport(
          T,
          reportId,
          { action: "accept", notes: "Checked by hand." },
          PROOFS,
        );
        const detail = yield* store.findingDetail(T, "F-1");
        return { noNotes, elsewhere, accepted, detail };
      }),
    );
    expect(read.noNotes.reason).toBe("invalid");
    expect(read.elsewhere.reason).toBe("not_found");
    expect(read.accepted).toMatchObject({
      state: "accepted",
      findingId: "F-1",
    });
    expect(read.detail?.history[0]?.whatChanged).toContain(
      "the operator accepted",
    );
    expect(read.detail?.report?.reviewNotes).toBe("Checked by hand.");

    const path2 = newDatabasePath();
    const back = await onStore(path2, (store) =>
      Effect.gen(function* () {
        const reportId = yield* failed(store, path2);
        const move = yield* store.decideReport(
          T,
          reportId,
          { action: "return", notes: "Show B's session cookie." },
          PROOFS,
        );
        return { move, stored: yield* store.report(reportId) };
      }),
    );
    expect(back.move).toMatchObject({ state: "returned", runAgain: false });
    expect(back.stored).toMatchObject({
      verdictReason: "Show B's session cookie.",
      decidedBy: "operator",
    });
  });

  // Round intentgroups: an ended goal still says "Needs you" for a failed review, so the
  // server has to take the decision there.
  test("each decision is taken after the goal has ended, and the goal then needs nobody", async () => {
    for (const decision of [
      { action: "rerun" },
      { action: "accept" },
      { action: "return", notes: "Show B's session cookie." },
    ] as const) {
      const path = newDatabasePath();
      const read = await onStore(path, (store) =>
        Effect.gen(function* () {
          const reportId = yield* failed(store, path);
          yield* raw(
            path,
            `UPDATE goals SET status = 'ended', ended_at = 1, ended_by = 'operator',
               end_reason = '' WHERE id = ?`,
            GOAL,
          );
          const before = (yield* store.loadGoal(GOAL))?.attention;
          const move = yield* store.decideReport(T, reportId, decision, PROOFS);
          const after = (yield* store.loadGoal(GOAL))?.attention;
          return { before, state: move.state, after };
        }),
      );
      expect(read.before).toMatchObject({
        intents: 1,
        reasons: [{ kind: "report_waiting", count: 1 }],
      });
      expect(read.state).toBe(
        { rerun: "triaging", accept: "accepted", return: "returned" }[
          decision.action
        ] as typeof read.state,
      );
      expect(read.after).toMatchObject({ needed: false, count: 0 });
    }
  });
});

describe("the verdict a worker is owed (findings loop F6c)", () => {
  /** The wake rows of the store's one intent: report, verdict, whom, delivered or not. */
  const wakeRows = (path: string) =>
    rows<{
      report_id: string;
      verdict: string;
      attempt_id: string;
      delivered_by: string | null;
    }>(
      path,
      `SELECT report_id, verdict, attempt_id, delivered_by FROM report_wakes
       ORDER BY created_at, report_id`,
    );

  test("every verdict owes a wake, and no other move does: valid triage, a failed review and Re-run write none", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const first = yield* submit(store, "att-1", "op-1");
        const received = yield* wakeRows(path);
        yield* run(store, first.reportId, "triage", VALID);
        const afterTriage = yield* wakeRows(path);
        yield* run(
          store,
          first.reportId,
          "review",
          returned("Show B's cookie."),
        );
        const afterReturn = yield* store.owedWakesOfIntent(INTENT);
        // Its worker read it; the next report is dismissed by the triager.
        yield* store.markWakesDelivered([first.reportId], {
          attemptId: "att-1",
          by: "await",
        });
        const second = yield* submit(store, "att-1", "op-2");
        yield* run(store, second.reportId, "triage", {
          verdict: "dismissed",
          reason: "5012 is A's own session.",
        });
        const afterDismissal = yield* store.owedWakesOfIntent(INTENT);
        yield* store.markWakesDelivered([second.reportId], {
          attemptId: "att-1",
          by: "await",
        });
        // A review that fails, and its Re-run, are no verdict; the operator's Accept is.
        const third = yield* submit(store, "att-1", "op-3");
        yield* store.failReportStage(third.reportId, "triage", "No proxy.");
        const afterFailure = yield* store.owedWakesOfIntent(INTENT);
        yield* store.decideReport(
          T,
          third.reportId,
          { action: "rerun" },
          PROOFS,
        );
        const afterRerun = yield* store.owedWakesOfIntent(INTENT);
        yield* store.failReportStage(third.reportId, "triage", "No proxy.");
        yield* store.decideReport(
          T,
          third.reportId,
          { action: "accept", notes: "Checked by hand." },
          PROOFS,
        );
        const afterAccept = yield* store.owedWakesOfIntent(INTENT);
        return {
          ids: [first.reportId, second.reportId, third.reportId],
          received,
          afterTriage,
          afterReturn,
          afterDismissal,
          afterFailure,
          afterRerun,
          afterAccept,
          all: yield* wakeRows(path),
        };
      }),
    );
    expect(read.received).toEqual([]);
    expect(read.afterTriage).toEqual([]);
    expect(read.afterReturn).toMatchObject([
      {
        reportId: read.ids[0],
        verdict: "returned",
        attemptId: "att-1",
        intentId: INTENT,
        goalId: GOAL,
      },
    ]);
    expect(read.afterDismissal).toMatchObject([
      { reportId: read.ids[1], verdict: "dismissed" },
    ]);
    expect(read.afterFailure).toEqual([]);
    expect(read.afterRerun).toEqual([]);
    expect(read.afterAccept).toMatchObject([
      { reportId: read.ids[2], verdict: "accepted" },
    ]);
    expect(read.all).toEqual([
      {
        report_id: read.ids[0] ?? "",
        verdict: "returned",
        attempt_id: "att-1",
        delivered_by: "await",
      },
      {
        report_id: read.ids[1] ?? "",
        verdict: "dismissed",
        attempt_id: "att-1",
        delivered_by: "await",
      },
      {
        report_id: read.ids[2] ?? "",
        verdict: "accepted",
        attempt_id: "att-1",
        delivered_by: null,
      },
    ]);
  });

  test("the wake is written in the verdict's own transaction: a wake that cannot be written leaves the report unsettled, for a reviewer's verdict and for the operator's", async () => {
    // Every insert into report_wakes fails: were the wake written after the verdict's
    // transaction, the verdict would stand without it, and a restart would find no debt.
    const NO_WAKE = `CREATE TRIGGER no_wake BEFORE INSERT ON report_wakes
      BEGIN SELECT RAISE(ABORT, 'no wake can be written'); END`;
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* run(store, reportId, "triage", VALID);
        yield* raw(path, NO_WAKE);
        const settle = yield* Effect.exit(
          run(store, reportId, "review", returned("Show B's cookie.")),
        );
        const afterReviewer = yield* store.report(reportId);
        const events = yield* rows<{ kind: string }>(
          path,
          `SELECT kind FROM events WHERE kind LIKE 'report.%'`,
        );
        return { settle, afterReviewer, events, wakes: yield* wakeRows(path) };
      }),
    );
    expect(read.settle._tag).toBe("Failure");
    expect(read.afterReviewer).toMatchObject({
      state: "reviewing",
      verdictReason: null,
    });
    expect(read.events.map((event) => event.kind)).not.toContain(
      "report.returned",
    );
    expect(read.wakes).toEqual([]);

    const path2 = newDatabasePath();
    const operator = await onStore(path2, (store) =>
      Effect.gen(function* () {
        yield* working(store, path2, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* store.failReportStage(reportId, "triage", "No proxy.");
        yield* raw(path2, NO_WAKE);
        const accept = yield* Effect.exit(
          store.decideReport(T, reportId, { action: "accept" }, PROOFS),
        );
        const back = yield* Effect.exit(
          store.decideReport(
            T,
            reportId,
            { action: "return", notes: "Show B's cookie." },
            PROOFS,
          ),
        );
        return {
          accept,
          back,
          stored: yield* store.report(reportId),
          finding: yield* store.findingDetail(T, "F-1"),
        };
      }),
    );
    expect(operator.accept._tag).toBe("Failure");
    expect(operator.back._tag).toBe("Failure");
    expect(operator.stored).toMatchObject({
      state: "review_failed",
      findingId: null,
    });
    expect(operator.finding).toBeUndefined();
  });

  test("a wake belongs to the worker parked on the intent when the verdict lands, else to the one that submitted the report", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* run(store, reportId, "triage", VALID);
        // A second worker now holds the intent, parked: the first was stopped.
        yield* store.seedAttempt({
          targetId: T,
          goalId: GOAL,
          goal: "Account isolation",
          intentId: INTENT,
          question: CLAIM,
          attemptId: "att-2",
          workerId: "worker-1",
          harnessInstanceId: "pi-main",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: "ses_att-2",
          chain: { run: 1, index: 0, worker: "{}", resumedFrom: "att-1" },
        });
        yield* store.handBackClaim(INTENT, "att-1", "att-2");
        yield* raw(
          path,
          `UPDATE attempts SET status = 'succeeded', ended_at = 5, parked_at = 5 WHERE id = 'att-2'`,
        );
        yield* run(store, reportId, "review", returned("Show B's cookie."));
        return {
          owed: yield* store.owedWakesOfIntent(INTENT),
          due: yield* store.wakesDue(),
        };
      }),
    );
    expect(read.owed).toMatchObject([{ attemptId: "att-2" }]);
    expect(read.due).toMatchObject([
      { parkedAttemptId: "att-2", verdict: "returned" },
    ]);
  });

  test("one finding per claim: once a report of the intent is accepted, no worker of it stores a second — not the one that submitted it, not another", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* run(store, reportId, "triage", VALID);
        yield* run(store, reportId, "review", ACCEPTED);
        const own = yield* refusalOf(submit(store, "att-1", "op-2"));
        // Another worker takes the intent over (its first was stopped) and tries too.
        yield* store.seedAttempt({
          targetId: T,
          goalId: GOAL,
          goal: "Account isolation",
          intentId: INTENT,
          question: CLAIM,
          attemptId: "att-2",
          workerId: "worker-1",
          harnessInstanceId: "pi-main",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: "ses_att-2",
          chain: { run: 1, index: 0, worker: "{}", resumedFrom: "att-1" },
        });
        yield* store.handBackClaim(INTENT, "att-1", "att-2");
        yield* store.recordObservation(
          callerFor("att-2"),
          multiCaseInput({
            operationId: "op-att-2",
            outcome: "positive",
            requests: [
              { caidoId: "5010", kind: "sent" as const, identifies: "fixed" },
              { caidoId: "5012", kind: "sent" as const },
            ],
          }),
        );
        const other = yield* refusalOf(submit(store, "att-2", "op-3"));
        const findings = yield* rows<{ n: number }>(
          path,
          `SELECT COUNT(*) AS n FROM findings`,
        );
        const reports = yield* rows<{ n: number }>(
          path,
          `SELECT COUNT(*) AS n FROM report_submissions`,
        );
        return { reportId, own, other, findings, reports };
      }),
    );
    expect(read.own.reason).toBe("already_accepted");
    expect(read.own.detail).toContain(`your report ${read.reportId}`);
    expect(read.other.reason).toBe("already_accepted");
    expect(read.other.detail).toContain(
      `report ${read.reportId} of this intent, submitted by an earlier worker`,
    );
    expect(read.findings[0]?.n).toBe(1);
    expect(read.reports[0]?.n).toBe(1);
  });

  test("one finding per run of the intent, not for ever: an acceptance the intent completed on belongs to its earlier life, and after a Reopen its worker submits a report again (F6c review 1, L3)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* run(store, reportId, "triage", VALID);
        yield* run(store, reportId, "review", ACCEPTED);
        // Still this run of the intent: refused.
        const sameLife = yield* refusalOf(submit(store, "att-1", "op-2"));
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "completed_positive",
          kind: "intent.completed",
          payload: { outcome: "completed_positive" },
        });
        // A completion and the acceptance before it never share a millisecond with the
        // reopened run's clock reads below.
        yield* Effect.sleep("5 millis");
        yield* store.reopenIntent(HOST, INTENT);
        yield* store.seedAttempt({
          targetId: T,
          goalId: GOAL,
          goal: "Account isolation",
          intentId: INTENT,
          question: CLAIM,
          attemptId: "att-2",
          workerId: "worker-1",
          harnessInstanceId: "pi-main",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: "ses_att-2",
          chain: { run: 2, index: 0, worker: "{}", resumedFrom: null },
        });
        yield* store.claimIntent(HOST, INTENT, "att-2");
        yield* store.recordObservation(
          callerFor("att-2"),
          multiCaseInput({
            operationId: "op-att-2",
            outcome: "positive",
            requests: [
              { caidoId: "5010", kind: "sent" as const, identifies: "fixed" },
              { caidoId: "5012", kind: "sent" as const },
            ],
          }),
        );
        const again = yield* Effect.result(submit(store, "att-2", "op-3"));
        return { reportId, sameLife, again };
      }),
    );
    expect(read.sameLife.reason).toBe("already_accepted");
    expect(read.again._tag).toBe("Success");
    if (read.again._tag === "Success")
      expect(read.again.success.reportId).not.toBe(read.reportId);
  });
});

describe("the intent's standing verdict: what every worker's opening names (F6c fix 1, L1)", () => {
  const DISMISSED = {
    verdict: "dismissed",
    reason: "5012 is A's own invoice.",
  } as const;

  test("the newest report of the intent, returned or dismissed, stands whatever was delivered; a newer report, an acceptance or none ends it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const none = yield* store.standingVerdictOfIntent(INTENT);
        const first = yield* submit(store, "att-1", "op-1");
        const inFlight = yield* store.standingVerdictOfIntent(INTENT);
        yield* run(store, first.reportId, "triage", VALID);
        yield* run(
          store,
          first.reportId,
          "review",
          returned("Show B's cookie."),
        );
        const owed = yield* store.standingVerdictOfIntent(INTENT);
        // Delivered: it stands all the same. A harness took the message; nothing says a
        // worker acted on it.
        yield* store.markWakesDelivered([first.reportId], {
          attemptId: "att-1",
          by: "wake",
        });
        const delivered = yield* store.standingVerdictOfIntent(INTENT);
        // A newer report is submitted: the old verdict is not the last word any more.
        const second = yield* submit(store, "att-1", "op-2");
        const superseded = yield* store.standingVerdictOfIntent(INTENT);
        yield* run(store, second.reportId, "triage", DISMISSED);
        const dismissed = yield* store.standingVerdictOfIntent(INTENT);
        const third = yield* submit(store, "att-1", "op-3");
        yield* run(store, third.reportId, "triage", VALID);
        yield* run(store, third.reportId, "review", ACCEPTED);
        const accepted = yield* store.standingVerdictOfIntent(INTENT);
        return {
          first: first.reportId,
          second: second.reportId,
          none,
          inFlight,
          owed,
          delivered,
          superseded,
          dismissed,
          accepted,
        };
      }),
    );
    expect(read.none).toBeUndefined();
    expect(read.inFlight).toBeUndefined();
    expect(read.owed).toEqual({ reportId: read.first, verdict: "returned" });
    expect(read.delivered).toEqual({
      reportId: read.first,
      verdict: "returned",
    });
    expect(read.superseded).toBeUndefined();
    expect(read.dismissed).toEqual({
      reportId: read.second,
      verdict: "dismissed",
    });
    // An accepted report asks nothing of the next worker.
    expect(read.accepted).toBeUndefined();
  });

  test("a verdict the intent completed after belongs to its earlier life: a Reopen's worker is not told it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        yield* run(store, reportId, "triage", VALID);
        yield* run(store, reportId, "review", returned("Show B's cookie."));
        const before = yield* store.standingVerdictOfIntent(INTENT);
        yield* Effect.sleep("5 millis");
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "completed_negative",
          kind: "intent.completed",
          payload: { outcome: "completed_negative" },
        });
        const completed = yield* store.standingVerdictOfIntent(INTENT);
        yield* store.reopenIntent(HOST, INTENT);
        const reopened = yield* store.standingVerdictOfIntent(INTENT);
        return { reportId, before, completed, reopened };
      }),
    );
    expect(read.before).toEqual({
      reportId: read.reportId,
      verdict: "returned",
    });
    expect(read.completed).toBeUndefined();
    expect(read.reopened).toBeUndefined();
  });
});

describe("what the worker reads", () => {
  test("the pending report: under review (undecided), settled and not collected (decided), collected (none)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* working(store, path, "att-1");
        const none = yield* store.pendingReportOf("att-1");
        const { reportId } = yield* submit(store, "att-1", "op-1");
        const reviewing = yield* store.pendingReportOf("att-1");
        yield* run(store, reportId, "triage", VALID);
        yield* run(store, reportId, "review", ACCEPTED);
        const decided = yield* store.pendingReportOf("att-1");
        // Its verdict reached it as the answer to its wait: the wake is delivered, once.
        const delivered = yield* store.markWakesDelivered([reportId], {
          attemptId: "att-1",
          by: "await",
        });
        const deliveredTwice = yield* store.markWakesDelivered([reportId], {
          attemptId: "att-1",
          by: "wake",
        });
        const told = yield* store.pendingReportOf("att-1");
        const accepted = yield* store.acceptedReportOfIntent(INTENT);
        // Once the intent has completed on it, it confirms nothing again (M2): a Reopen
        // starts over.
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "completed_positive",
          kind: "intent.completed",
          payload: { outcome: "completed_positive" },
        });
        const counted = yield* store.acceptedReportOfIntent(INTENT);
        return {
          reportId,
          none,
          reviewing,
          decided,
          delivered,
          deliveredTwice,
          told,
          accepted,
          counted,
        };
      }),
    );
    expect(read.none).toBeUndefined();
    expect(read.reviewing).toEqual({ reportId: read.reportId, decided: false });
    expect(read.decided).toEqual({ reportId: read.reportId, decided: true });
    expect(read.delivered).toBe(1);
    expect(read.deliveredTwice).toBe(0);
    expect(read.told).toBeUndefined();
    expect(read.accepted).toEqual({
      reportId: read.reportId,
      attemptId: "att-1",
      findingId: "F-1",
    });
    expect(read.counted).toBeUndefined();
  });
});
