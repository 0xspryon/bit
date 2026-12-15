/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): how a fact check, a verification or a
 * finding intent is settled by its end's result.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { acceptedReportFor, multiCaseInput } from "../persistence/fixtures";
import { attemptWire } from "../mcp/attemptReads";
import { LEAVE_KINDS } from "../persistence/goalLoopStore";
import { RunSupervisor } from "./supervisor";
import { positiveVerdictVoided, unendedOutcomes } from "./workerChain";
import {
  afterTriage,
  attemptsOf,
  callerOf,
  chainKinds,
  citedPositive,
  HOST,
  huntPath,
  input,
  intentOf,
  kindIntent,
  newWorld,
  onStore,
  release,
  removeTestDirectories,
  seed,
  TARGET,
  until,
  viewOf,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

/* ── A fact check and a verification are settled by a result, nothing else ──── */

/**
 * F5 review 1, F1. Seen live: a fact-check worker recorded a positive (triage valid), called
 * `end_attempt` with `confirmed`, and was stopped while the result was checked; the operator
 * dismissed the pending result and the intent completed *confirmed*, on the observation
 * alone. For these two kinds only an end carrying the kind's positive result, over a claim
 * nobody dismissed, is a Positive.
 */
describe("a fact check or a verification is Positive by its end's result alone (F5 review 1, F1)", () => {
  /** `end_attempt` with the kind's positive result, as far as its triage starting. */
  const beginPositiveEnd = async (
    world: World,
    attemptId: string,
    kind: "fact_check" | "verification",
  ) => {
    const caller = await callerOf(world, attemptId);
    const begun = await onStore(world, (store) =>
      store.beginAttemptEnd(caller, {
        operationId: `end-${attemptId}`,
        verdict: "positive",
        reason: "Request 185 shows it.",
        ...(kind === "fact_check"
          ? { factCheckResult: "confirmed" as const }
          : { verificationResult: "reproduced" as const }),
      }),
    );
    if (begun._tag !== "started")
      throw new Error(`expected a started result claim, got ${begun._tag}`);
    return begun.triageId;
  };

  const listed = (world: World, intentId: string) =>
    onStore(world, (store) =>
      Effect.gen(function* () {
        const intent = yield* store.intent(intentId);
        const rows = yield* store.attemptsForIntent(intentId);
        const observations = yield* store.observationsForIntent(intentId);
        const dismissed = (yield* store.triagesForIntent(intentId)).filter(
          (claim) => claim.status === "dismissed",
        );
        return rows.map((row, index) =>
          attemptWire(
            row,
            index + 1,
            observations.filter(
              (observation) => observation.provenance.attemptId === row.id,
            ),
            rows,
            dismissed.filter((claim) => claim.attemptId === row.id),
            intent?.kind,
          ),
        );
      }),
    );

  for (const kind of ["fact_check", "verification"] as const)
    test(`${kind}: a worker that recorded a valid positive and never ended confirms nothing — no outcome, and no reader calls the attempt positive`, async () => {
      const world = newWorld();
      try {
        const { intentId } = await kindIntent(world, kind);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        await citedPositive(world, started.attemptId);
        await release(world, started.harnessSessionId);
        const done = await until(
          () => intentOf(world, intentId),
          (intent) => intent?.status !== "claimed",
        );
        // Open again with nothing derived: its one worker gave no result.
        expect(done?.status).toBe("open");
        const kinds = await chainKinds(world, intentId);
        expect(kinds.at(-1)).toBe("intent.chain.no_result");
        expect(kinds).not.toContain("intent.completed");
        expect(
          await onStore(world, (store) => store.chainRunOutcomes(intentId, 1)),
        ).toEqual([]);
        // The observation is still there, as knowledge.
        expect(
          await onStore(world, (store) =>
            store.attemptOutcomes(started.attemptId),
          ),
        ).toEqual(["positive"]);
        // The page and list_attempts agree: the attempt has no result.
        const view = await viewOf(world, intentId);
        expect(view.result?.state).toBe("open");
        expect(view.attemptList[0]?.result).toBeNull();
        expect(view.attemptList[0]?.observationCount).toBe(1);
        expect((await listed(world, intentId))[0]?.result).toBeNull();
      } finally {
        await world.runtime.dispose();
      }
    });

  test("fact_check: a Positive end with no result beside it — a row no tool writes — completes nothing: the chain's step holds the rule its SQL holds (F5 review 2, L3)", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "fact_check");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      // `end_attempt` refuses a fact check's Positive without `confirmed`, so the end is
      // written by hand: a Positive verdict, and no result.
      const database = new Database(huntPath(world));
      try {
        database
          .query(
            "UPDATE attempts SET end_verdict = 'positive', end_reason = 'It shows it.', end_at = ? WHERE id = ?",
          )
          .run(Date.now(), started.attemptId);
      } finally {
        database.close();
      }
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("open");
      expect(await chainKinds(world, intentId)).not.toContain(
        "intent.completed",
      );
      expect(
        await onStore(world, (store) => store.chainRunOutcomes(intentId, 1)),
      ).toEqual([]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a finding intent is confirmed only by an accepted report (F6b-1): a positive observation with no end completes nothing", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "finding");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).not.toBe("completed_positive");
      expect((await listed(world, intentId))[0]?.result).not.toBe("positive");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a finding intent whose worker's report was accepted completes Positive though the worker never ended (F6b-1)", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "finding");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      const findingId = await onStore(world, (store) =>
        acceptedReportFor(store, caller, ["185"]),
      );
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(findingId).toBe("F-1");
      expect(done?.status).toBe("completed_positive");
      // One finding: the intent's completion stores none of its own.
      expect(
        (await onStore(world, (store) => store.findingSummaries(TARGET))).map(
          (each) => each.findingId,
        ),
      ).toEqual(["F-1"]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an accepted report completes its finding intent at the worker's own step: a chain's next worker is never started (F6b-1)", async () => {
    const world = newWorld();
    try {
      // Two workers: the chain's end would count the accepted report too, so only the
      // step itself tells whether the acceptance completed the intent before worker 2.
      const { intentId } = await kindIntent(world, "finding", 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      await onStore(world, (store) =>
        acceptedReportFor(store, caller, ["185"]),
      );
      await release(world, started.harnessSessionId);
      await until(
        async () => ({
          intent: await intentOf(world, intentId),
          attempts: (await attemptsOf(world, intentId)).length,
        }),
        (now) => now.intent?.status !== "claimed" || now.attempts > 1,
      );
      expect((await intentOf(world, intentId))?.status).toBe(
        "completed_positive",
      );
      expect((await attemptsOf(world, intentId)).map((row) => row.id)).toEqual([
        started.attemptId,
      ]);
    } finally {
      await world.runtime.dispose();
    }
  });

  /**
   * The reviewer's live route: the result's triage is running when the operator stops the
   * attempt. The attempt settles first; the cut-short check is then recorded pending.
   */
  const stoppedMidResultTriage = async (world: World) => {
    const { intentId } = await kindIntent(world, "fact_check");
    const started = await world.run(
      Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
    );
    await citedPositive(world, started.attemptId);
    const triageId = await beginPositiveEnd(
      world,
      started.attemptId,
      "fact_check",
    );
    const stopped = await world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        s.stop(started.attemptId, "Enough for now."),
      ),
    );
    expect(stopped.status).toBe("interrupted");
    // Held for the check, not paused on the stop: its own result is still with the triager.
    await until(
      () => chainKinds(world, intentId),
      (kinds) => kinds.at(-1) === "intent.chain.triage_pending",
    );
    // No end is on the row until the check is recorded.
    expect(
      (await attemptsOf(world, intentId))[0]?.end_verdict ?? null,
    ).toBeNull();
    await onStore(world, (store) =>
      store.settleTriage(triageId, {
        status: "pending",
        cause: "triager_failed",
        reason:
          "its worker's attempt ended (interrupted) while the triager ran",
      }),
    );
    // The end the worker gave is recorded with its claim, though the attempt was stopped.
    const row = (await attemptsOf(world, intentId))[0];
    expect(row?.status).toBe("interrupted");
    expect(row?.end_verdict).toBe("positive");
    expect(row?.end_result).toBe("confirmed");
    return { intentId, started, triageId };
  };

  test("Stop during the result's triage, then the operator dismisses the pending result: never Confirmed", async () => {
    const world = newWorld();
    try {
      const { intentId, started, triageId } =
        await stoppedMidResultTriage(world);
      await afterTriage(world, intentId);
      await Bun.sleep(60);
      // Still held: the claim is pending.
      expect((await intentOf(world, intentId))?.status).toBe("open");
      expect((await viewOf(world, intentId)).result?.state).toBe(
        "triage_pending",
      );

      await onStore(world, (store) =>
        store.resolvePendingTriage(triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "No request shows the limit enforced.",
        }),
      );
      await afterTriage(world, intentId);
      const kinds = await until(
        () => chainKinds(world, intentId),
        (found) => found.at(-1) !== "intent.chain.triage_pending",
      );
      // The stop is what is left: the chain pauses, and nothing was completed.
      expect(kinds.at(-1)).toBe("intent.chain.paused");
      expect(kinds).not.toContain("intent.completed");
      const intent = await intentOf(world, intentId);
      expect(intent?.status).toBe("open");
      expect(
        await onStore(world, (store) => store.chainRunOutcomes(intentId, 1)),
      ).toEqual([]);
      // Its positive observation still stands: it is knowledge, and decides nothing.
      expect(
        await onStore(world, (store) =>
          store.attemptOutcomes(started.attemptId),
        ),
      ).toEqual(["positive"]);
      // The page: no "Confirmed" above "dismissed by you".
      const view = await viewOf(world, intentId);
      expect(view.result?.state).toBe("open");
      expect(view.attemptList[0]?.result).toBeNull();
      expect(view.attemptList[0]?.positiveDismissed).toBe(true);
      expect(view.attemptList[0]?.end?.result).toBe("confirmed");
      // list_attempts: no result, and the dismissal said as the result's.
      const wire = (await listed(world, intentId))[0];
      expect(wire?.result).toBeNull();
      expect(wire?.positives_dismissed?.[0]).toContain(
        'ended with ("Fact check confirmed: The limit is 30 requests a minute, and enforced.") was dismissed afterwards by the operator',
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Stop during the result's triage, then the operator marks the pending result valid: Confirmed, on the end the worker gave", async () => {
    const world = newWorld();
    try {
      const { intentId, triageId } = await stoppedMidResultTriage(world);
      await onStore(world, (store) =>
        store.resolvePendingTriage(triageId, {
          status: "valid",
          decidedBy: "operator",
          reason: null,
        }),
      );
      await afterTriage(world, intentId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "open" && intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_positive");
      const view = await viewOf(world, intentId);
      expect(view.result?.state).toBe("confirmed");
      expect(view.attemptList[0]?.result).toBe("positive");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a Positive end with no result beside it is not one on a fact check (a row from outside the tool)", () => {
    const base = { outcomes: ["positive"], dismissed: false };
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "fact_check",
        endResult: null,
      }),
    ).toBe(true);
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "fact_check",
        endResult: "confirmed",
      }),
    ).toBe(false);
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "verification",
        endResult: "confirmed",
      }),
    ).toBe(true);
    // A finding intent's Positive end stands beside `confirmed` only (F6b-1): what one
    // carries once its report was accepted.
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "finding",
        endResult: null,
      }),
    ).toBe(true);
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "finding",
        endResult: "confirmed",
      }),
    ).toBe(false);
    // A dismissed result voids it whatever observation stands.
    expect(
      positiveVerdictVoided({
        ...base,
        endVerdict: "positive",
        kind: "fact_check",
        endResult: "confirmed",
        resultDismissed: true,
      }),
    ).toBe(true);
    expect(unendedOutcomes("fact_check", ["positive"])).toEqual([]);
    expect(unendedOutcomes("verification", ["negative"])).toEqual([]);
    expect(unendedOutcomes("finding", ["positive"])).toEqual([]);
    expect(unendedOutcomes("exploration", ["positive"])).toEqual(["positive"]);
  });
});

/* ── A finding intent confirmed through its chain (F6a review 1, L5; F6b-1) ──────── */

/**
 * The chain, run: a worker of a finding intent records a positive, submits its report and
 * is gone before the verdict — its session released, no end. The chain holds the intent
 * for the report; the review finishes without it and accepts, which stores revision 1; the
 * chain is driven on and completes the intent Positive — once, storing nothing more.
 */
describe("a finding intent confirmed through its chain stores its finding (F6a review 1, L5; F6b-1)", () => {
  const CLAIM = "GET /api/v2/invoices/{id} returns another account's invoice.";

  test("report submitted → the worker's turn ends → it is parked on the report → accepted stores revision 1 → its session is gone, so the intent completes on the report, once (F6c)", async () => {
    const world = newWorld();
    try {
      const lead = await seed(world, 0);
      const intentId = "int-finding-chain";
      await onStore(world, (store) =>
        store.addIntent(HOST, {
          operationId: `op-${intentId}`,
          goalId: "goal-1",
          intentId,
          question: CLAIM,
          anchorObservationIds: [],
          addressesDimension: null,
          kind: "finding",
          markers: [
            { kind: "present", text: "alice's token returns B's invoice" },
            { kind: "absent", text: "the response is 403 with no invoice" },
            { kind: "negative_control", text: "alice reads her own invoice" },
          ],
          linkedIntentIds: [lead],
        }),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const caller = await callerOf(world, started.attemptId);
      const { observationId, reportId } = await onStore(world, (store) =>
        Effect.gen(function* () {
          const recorded = yield* store.recordObservation(
            caller,
            multiCaseInput({
              operationId: "obs-confirming",
              outcome: "positive",
              requests: [{ caidoId: "185", kind: "sent", identifies: "fixed" }],
            }),
          );
          const receipt = yield* store.beginReport(
            caller,
            {
              operationId: "op-report",
              claim: CLAIM,
              impact: "Any customer reads any invoice.",
              limitations: "GET only.",
              markerResults: [
                { marker: "P1", result: "observed", requestIds: ["185"] },
                { marker: "A1", result: "not_observed", requestIds: ["185"] },
                { marker: "N1", result: "observed", requestIds: ["185"] },
              ],
              citedRequests: ["185"],
              reportBody: "## Steps",
              proofPaths: [],
            },
            {
              reportId: "rpt_chain",
              snapshotFolder: "/fleet/reports/rpt_chain",
              proofFiles: [],
              harnessSessionId: caller.harnessSessionId,
            },
          );
          return {
            observationId: recorded.observationId,
            reportId: receipt.reportId,
          };
        }),
      );
      // Its turn ends before its verdict: no end_attempt.
      await release(world, started.harnessSessionId);
      const chainKinds = () =>
        onStore(world, (store) =>
          Effect.map(store.intentEvents(intentId), (events) =>
            events
              .filter(
                (event) =>
                  event.kind.startsWith("intent.chain.") ||
                  event.kind === "intent.completed",
              )
              .map((event) => event.kind),
          ),
        );
      // Parked on the report: the intent stays its own, and nothing is stored while the
      // report is under review.
      await until(chainKinds, (kinds) => kinds.includes("intent.chain.parked"));
      expect((await intentOf(world, intentId))?.status).toBe("claimed");
      expect(
        await onStore(world, (store) => store.findingSummaries(TARGET)),
      ).toEqual([]);
      const held = await onStore(world, (store) =>
        store.reclaimTriageHeld(intentId, LEAVE_KINDS),
      );
      // Still under review: the hold is not lifted.
      expect(held).toBeUndefined();

      // The review finishes without the worker, and accepts.
      await onStore(world, (store) =>
        Effect.gen(function* () {
          for (const [stage, verdict] of [
            ["triage", "valid"],
            ["review", "accepted"],
          ] as const) {
            const runId = `run-${stage}`;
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
            yield* store.settleReportRun(
              runId,
              (id) => `${world.workspace}/findings/${id}/proofs`,
            );
          }
        }),
      );
      const wake = () =>
        world.run(
          Effect.flatMap(RunSupervisor, (s) =>
            s.wake({
              targetId: TARGET,
              intentId,
              workspace: world.workspace,
              title: "bit: shop",
            }),
          ),
        );
      // The harness no longer holds the parked session, and an acceptance leaves a fresh
      // worker nothing to do: the wake completes the intent on its report.
      expect(await wake()).toBe("released");
      const done = await intentOf(world, intentId);
      expect(done?.status).toBe("completed_positive");
      // A second pass over the settled intent stores nothing more.
      expect(await wake()).toBe("not_due");

      const findings = await onStore(world, (store) =>
        store.findingSummaries(TARGET),
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        findingId: "F-1",
        claim: CLAIM,
        revision: 1,
        sourceIntent: { intentId },
        sourceAttemptId: started.attemptId,
        report: { state: "current", sourceRevision: 1 },
      });
      const detail = await onStore(world, (store) =>
        store.findingDetail(TARGET, "F-1"),
      );
      expect(detail?.shown).toMatchObject({
        observationIds: [observationId],
        evidenceIds: ["185"],
        impact: "Any customer reads any invoice.",
        author: "bit",
      });
      expect(
        (await chainKinds()).filter((kind) => kind === "intent.completed"),
      ).toHaveLength(1);
    } finally {
      await world.runtime.dispose();
    }
  });
});
