/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): a worker parked on its report, and woken
 * in the same session with the verdict (findings loop F6c).
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  acceptedReportFor,
  reportThrough,
  runReportStage,
} from "../persistence/fixtures";
import { WAKE_WAITING_KIND, parkedStopRefusal } from "../persistence/parked";
import { parkedClaimWords, reportHeldEndRefusal } from "../persistence/store";
import { RunSupervisor } from "./supervisor";
import {
  VERDICT_TOLD_AGAIN_BECAUSE,
  VERDICT_TOLD_AGAIN_OWN,
} from "@bit/prompts";
import { bodiesBlock, idsOut } from "../fixture/factBodies";
import {
  afterCompactionOf,
  afterTriage,
  announceEnd,
  askWindDown,
  attemptsOf,
  callerOf,
  chainKinds,
  citedPositive,
  compacted,
  directories,
  historyOf,
  HOST,
  huntPath,
  input,
  intentOf,
  kindIntent,
  lastPrompt,
  newWorld,
  observe,
  onStore,
  pauseGoal,
  release,
  removeTestDirectories,
  resumeAt,
  resumedOk,
  runningOf,
  setDefaultWorker,
  splitKind,
  startsIn,
  SUMMARY,
  TARGET,
  taskOf,
  until,
  viewOf,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

/* ── Parked on a report, and woken with its verdict (findings loop F6c) ────── */

const wakeOf = (world: World, intentId: string) =>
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

const stopParkedOf = (world: World, attemptId: string, reason?: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (s) =>
      s.stopParked({
        targetId: TARGET,
        attemptId,
        reason,
        workspace: world.workspace,
        title: "bit: shop",
      }),
    ),
  );

/** The attempt parked on the intent: its newest, once `parked_at` is on its row. */
const parkedOf = async (world: World, intentId: string) => {
  const rows = await until(
    () => attemptsOf(world, intentId),
    (found) =>
      found.at(-1)?.parked_at != null && found.at(-1)?.status !== "running",
  );
  const row = rows.at(-1);
  if (row === undefined) throw new Error("no parked attempt");
  return row;
};

const wakesOf = (world: World) =>
  onStore(world, (store) => store.reportWakesOfGoal("goal-1"));

/** A finding intent's worker with a positive on record and a report under review. */
const reportUnderReview = async (world: World, extra = 0) => {
  const { intentId } = await kindIntent(world, "finding", extra);
  const started = await world.run(
    Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
  );
  await citedPositive(world, started.attemptId);
  const caller = await callerOf(world, started.attemptId);
  const { reportId } = await onStore(world, (store) =>
    reportThrough(store, caller, ["185"], [["triage", "valid"]]),
  );
  return { intentId, started, caller, reportId };
};

const RETURN_NOTES =
  "Show B's session cookie in the request.\nAnd the 403 that C gets on the same route.";

describe("a worker parked on its report, and woken with its verdict (findings loop F6c)", () => {
  test("a worker whose turn ends while its report is checked is parked: it keeps its intent, its session is ended, no summary is asked, no next worker starts and it takes no place; the verdict wakes the same session, told in full; resubmitted and accepted, it ends Positive with one finding (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      // Two workers: a parked first worker must not hand on to the second.
      const { intentId, started, caller, reportId } = await reportUnderReview(
        world,
        1,
      );
      // end_attempt is refused while its report is in flight, whatever the verdict given.
      const refused = await onStore(world, (store) =>
        Effect.flip(
          store.recordAttemptEnd(caller, {
            operationId: `end-${started.attemptId}`,
            verdict: "inconclusive",
            inconclusiveReason: "out_of_time",
            findingResult: "inconclusive",
            reason: "The reviewer is slow.",
            handoffSummary: SUMMARY,
          }),
        ),
      );
      expect(refused).toMatchObject({
        reason: "invalid",
        detail: reportHeldEndRefusal({ id: reportId, state: "reviewing" }),
      });
      expect((refused as { detail: string }).detail).toContain(
        "end your turn now without calling end_attempt: bit wakes this same session with the verdict",
      );
      // Its wait ran out, and its turn ends.
      await release(world, started.harnessSessionId);
      const parked = await parkedOf(world, intentId);
      expect(parked.id).toBe(started.attemptId);
      expect(parked.status).toBe("succeeded");
      expect(parked.end_verdict).toBeNull();
      // No summary was asked of it, and its session is ended: nothing of it runs.
      expect(parked.handoff_state).toBeNull();
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        1,
      );
      await until(
        async () => [...world.fake.ended],
        (ended) => ended.includes(started.harnessSessionId),
      );
      expect(await runningOf(world)).toEqual([]);
      // The intent stays its own, and no second worker started.
      const held = await intentOf(world, intentId);
      expect([held?.status, held?.claimedByAttemptId]).toEqual([
        "claimed",
        started.attemptId,
      ]);
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      expect(await chainKinds(world, intentId)).toEqual([
        "intent.chain.parked",
      ]);
      // It takes no place under "Run at most", and holds back no planner round.
      expect(await onStore(world, (store) => store.claimedIntents())).toEqual(
        [],
      );
      expect(
        (await onStore(world, (store) => store.workInFlight("goal-1"))).claimed,
      ).toBe(0);
      // The page: parked, with the reviewer; and one line in the intent's history.
      const view = await viewOf(world, intentId);
      expect(view.parked).toEqual({
        attemptId: started.attemptId,
        reportId,
        with: "reviewer",
        wakeDue: false,
        since: parked.parked_at ?? 0,
      });
      expect(view.attemptList[0]?.parked).toEqual(view.parked);
      expect(await historyOf(world, intentId)).toContain(
        `Worker 1's turn ended while its report ${reportId} is being checked, so bit parked the attempt: it keeps the intent, takes no place under Run at most, and bit wakes its session with the verdict.`,
      );
      // No verdict, no wake: nothing is owed yet.
      expect(await wakeOf(world, intentId)).toBe("not_due");
      expect(await onStore(world, (store) => store.wakesDue())).toEqual([]);

      // The goal's default worker changes meanwhile: for the workers that have not started.
      await setDefaultWorker(world, "model-new");

      // The reviewer returns it.
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(
        (await onStore(world, (store) => store.wakesDue())).map((wake) => [
          wake.reportId,
          wake.verdict,
          wake.attemptId,
          wake.parkedAttemptId,
        ]),
      ).toEqual([[reportId, "returned", started.attemptId, started.attemptId]]);
      expect((await viewOf(world, intentId)).parked?.wakeDue).toBe(true);
      expect(await wakeOf(world, intentId)).toBe("woken");
      const rows = await attemptsOf(world, intentId);
      const woken = rows[1];
      if (woken === undefined) throw new Error("no woken attempt");
      // A continuing attempt of the same chain worker, in the same harness session.
      expect([
        woken.continues_attempt_id,
        woken.resumed_from,
        woken.chain_index,
        woken.harness_session_id,
        woken.reopen_refused,
      ]).toEqual([
        started.attemptId,
        started.attemptId,
        0,
        started.harnessSessionId,
        null,
      ]);
      expect(woken.model_id).toBe(rows[0]?.model_id ?? "");
      expect(woken.model_id).not.toBe("model-new");
      expect(world.fake.session(started.harnessSessionId).reopens).toHaveLength(
        1,
      );
      // Its first message: the verdict, the count, the next step, the notes in full.
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-session-resume");
      expect(opening).toContain(
        `This session now works as attempt ${woken.id}, after attempt ${started.attemptId}.`,
      );
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nWhat to do now: The reviewer returned it with the notes below. Fix each point — export any missing proof into proofs/ — and call submit_report again under a new operation_id.\nThe notes, in full:\n${RETURN_NOTES}`,
      );
      expect(opening).toContain(
        "your turn ended while your report was being checked, so bit parked the attempt and closed this session; the verdict is in now, and bit has reopened the session to give it to you",
      );
      // Delivered, by the wake, to the attempt that reads it — once.
      expect(await wakesOf(world)).toEqual([
        {
          reportId,
          verdict: "returned",
          deliveredTo: woken.id,
          deliveredBy: "wake",
        },
      ]);
      expect(await wakeOf(world, intentId)).toBe("not_due");
      // It runs again: a place is taken, and the page no longer says parked.
      expect(
        (await onStore(world, (store) => store.claimedIntents())).map(
          (each) => each.intentId,
        ),
      ).toEqual([intentId]);
      const after = await viewOf(world, intentId);
      expect(after.parked).toBeUndefined();
      expect(after.attemptList[0]?.parkedAt).toBe(parked.parked_at ?? 0);
      expect(after.attemptList[1]?.verdictsTold).toEqual([
        { reportId, verdict: "returned", by: "wake" },
      ]);
      expect(after.reports?.[0]?.toldAttempt).toEqual({
        attemptId: woken.id,
        number: 2,
        chainIndex: 0,
        by: "wake",
      });
      expect(await historyOf(world, intentId)).toContain(
        `Worker 1 started attempt 2 automatically, resumed from attempt 1, in the same session as attempt 1; bit woke it with the verdict on ${reportId} (returned).`,
      );

      // It fixes the report and submits again; this time its wait gets the acceptance.
      const again = await callerOf(world, woken.id);
      const findingId = await onStore(world, (store) =>
        acceptedReportFor(store, again, ["185"]),
      );
      expect(findingId).toBe("F-1");
      const ended = await onStore(world, (store) =>
        Effect.result(
          store.recordAttemptEnd(again, {
            operationId: `end-${woken.id}`,
            verdict: "positive",
            findingResult: "confirmed",
            reason: "Report accepted as F-1.",
          }),
        ),
      );
      expect(
        ended._tag === "Failure" ? ended.failure : undefined,
      ).toBeUndefined();
      await announceEnd(world, woken.id);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_positive");
      expect(
        (await onStore(world, (store) => store.findingSummaries(TARGET))).map(
          (each) => each.findingId,
        ),
      ).toEqual(["F-1"]);
      // The second worker of the chain never ran.
      expect((await attemptsOf(world, intentId)).length).toBe(2);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a verdict that lands while the worker's turn still runs pushes nothing into it; a turn that then ends without reading it is parked with the wake due, and woken at once — accepted, it completes the intent though the woken worker never ends (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, caller, reportId } =
        await reportUnderReview(world);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      // Nothing was sent into the running turn: its only message is its opening.
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        1,
      );
      // Not parked, so not due: the worker may still read it with its own wait.
      expect(await onStore(world, (store) => store.wakesDue())).toEqual([]);
      expect(await wakeOf(world, intentId)).toBe("not_due");
      // And it cannot give the claim up before it has read it. (A Positive end is what
      // the acceptance asks for, and is taken unread: `intentKinds.test.ts`.)
      const refused = await onStore(world, (store) =>
        Effect.flip(
          store.recordAttemptEnd(caller, {
            operationId: `end-${started.attemptId}`,
            verdict: "inconclusive",
            inconclusiveReason: "out_of_time",
            findingResult: "inconclusive",
            reason: "Out of time.",
            handoffSummary: "Nothing more was tried.",
          }),
        ),
      );
      expect((refused as { detail: string }).detail).toBe(
        reportHeldEndRefusal({ id: reportId, state: "accepted" }),
      );
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      const view = await viewOf(world, intentId);
      expect(view.parked).toMatchObject({ reportId, wakeDue: true });
      expect(await historyOf(world, intentId)).toContain(
        `Worker 1's turn ended while the verdict on its report ${reportId} had not reached it, so bit parked the attempt: it keeps the intent, takes no place under Run at most, and bit wakes its session with the verdict.`,
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: accepted by the reviewer · stored as F-1.\nWhat to do now: bit stored it as finding F-1. End your attempt now with end_attempt, verdict "positive"`,
      );
      // The woken worker says nothing more: the acceptance completes the intent anyway.
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_positive");
      expect(
        (await chainKinds(world, intentId)).filter(
          (kind) => kind === "intent.completed",
        ),
      ).toHaveLength(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a report whose review failed parks its worker 'with you'; Re-run is no verdict and wakes nobody; the operator's Return wakes it with the notes — and verdicts its own waits already read are not told again (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId } = await kindIntent(world, "finding", 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      const ids = await onStore(world, (store) =>
        Effect.gen(function* () {
          // Two it was answered itself: a return and a dismissal, read by its waits.
          const returned = yield* reportThrough(
            store,
            caller,
            ["185"],
            [
              ["triage", "valid"],
              ["review", "returned"],
            ],
          );
          const dismissed = yield* reportThrough(
            store,
            caller,
            ["185"],
            [["triage", "dismissed"]],
          );
          yield* store.markWakesDelivered(
            [returned.reportId, dismissed.reportId],
            { attemptId: caller.attemptId, by: "await" },
          );
          // The third: its triage could not run, so it waits for the operator.
          const waiting = yield* reportThrough(store, caller, ["185"], []);
          yield* store.failReportStage(
            waiting.reportId,
            "triage",
            "no proxy tool",
          );
          return {
            returned: returned.reportId,
            dismissed: dismissed.reportId,
            waiting: waiting.reportId,
          };
        }),
      );
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      expect((await viewOf(world, intentId)).parked).toMatchObject({
        attemptId: started.attemptId,
        reportId: ids.waiting,
        with: "operator",
        wakeDue: false,
      });
      expect(await historyOf(world, intentId)).toContain(
        `Worker 1's turn ended while its report ${ids.waiting} waits for you (its review failed), so bit parked the attempt: it keeps the intent, takes no place under Run at most, and bit wakes its session with the verdict.`,
      );
      // Nothing is owed while the operator has not decided.
      expect(await wakeOf(world, intentId)).toBe("not_due");
      // The operator returns it: that is a verdict, and it wakes the worker.
      await onStore(world, (store) =>
        store.decideReport(
          TARGET,
          ids.waiting,
          { action: "return", notes: "Cite the request that shows B's id." },
          (id) => `/fixture/findings/${id}/proofs`,
        ),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const rows = await attemptsOf(world, intentId);
      // The same worker carries on; the chain's second worker did not start.
      expect(rows.map((row) => row.chain_index)).toEqual([0, 0]);
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-session-resume");
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${ids.waiting}: returned by the operator.\nWhat to do now: The operator returned it with the notes below.`,
      );
      expect(opening).toContain(
        "The notes, in full:\nCite the request that shows B's id.",
      );
      expect(opening).not.toContain(ids.returned);
      expect(opening).not.toContain(ids.dismissed);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a session that cannot be reopened falls back to a fresh worker on the intent, with the same claim hand-over, told the same verdict, notes and next step, and why; the refusal is recorded as a Resume's is (F6c)", async () => {
    const world = newWorld();
    try {
      // The fake harness does not hold the session any more (`reopenable` stays false).
      const { intentId, started, reportId } = await reportUnderReview(world, 1);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const rows = await attemptsOf(world, intentId);
      const fresh = rows[1];
      if (fresh === undefined) throw new Error("no fresh attempt");
      // A fresh session for the same chain worker, the claim handed straight over.
      expect(fresh.continues_attempt_id).toBeNull();
      expect(fresh.harness_session_id).not.toBe(started.harnessSessionId);
      expect([fresh.chain_index, fresh.resumed_from]).toEqual([
        0,
        started.attemptId,
      ]);
      expect(fresh.reopen_refused).not.toBeNull();
      const held = await intentOf(world, intentId);
      expect([held?.status, held?.claimedByAttemptId]).toEqual([
        "claimed",
        fresh.id,
      ]);
      const opening = lastPrompt(world, fresh.harness_session_id ?? "");
      expect(splitKind(opening)).toBe("worker-handoff");
      expect(opening).toContain(
        `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nAn earlier worker on this intent submitted it. Its session could not be reopened (${fresh.reopen_refused ?? ""}), so you are told in its place. You carry the report on: its proofs are in that worker's attempt folder, named in your task.\nWhat to do now: The reviewer returned it with the notes below.`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      // Its task hands the parked attempt on, and says why it has no summary.
      const task = await taskOf(world, fresh.id);
      expect(task).toContain(
        "its worker was parked while its report was checked, so none was asked",
      );
      // And what that attempt did (F6c fix 1, L4): it recorded a positive, submitted the
      // report and gave no verdict — never "ended negative", which the verdict block
      // beside it would contradict.
      expect(task).toContain(
        `Attempt 1 (${started.attemptId}) on this intent ended with a report submitted, before it gave its own verdict on the intent.`,
      );
      expect(task).not.toContain("ended negative");
      expect(await wakesOf(world)).toEqual([
        {
          reportId,
          verdict: "returned",
          deliveredTo: fresh.id,
          deliveredBy: "fresh",
        },
      ]);
      const view = await viewOf(world, intentId);
      expect(view.attemptList[1]?.reopenRefused).toBe(
        fresh.reopen_refused ?? "none",
      );
      expect(view.attemptList[1]?.verdictsTold).toEqual([
        { reportId, verdict: "returned", by: "fresh" },
      ]);
      expect(
        (await historyOf(world, intentId)).find((line) =>
          line.startsWith("Worker 1 started attempt 2"),
        ),
      ).toBe(
        `Worker 1 started attempt 2 automatically, resumed from attempt 1, in a fresh session: the parked session could not be reopened (${fresh.reopen_refused ?? ""}); bit told it the verdict on ${reportId} (returned).`,
      );
      await release(world, fresh.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a parked worker nobody can wake — its session will not reopen and no fresh worker can start — releases its claim for the operator, the verdict still owed; the next Run is told it in its first message (F6c)", async () => {
    const world = newWorld();
    try {
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      // Its worker's harness instance is gone from this server while it was parked.
      const pill = (harness: string | null) =>
        JSON.stringify([
          {
            definitionId: "worker",
            pill: { harness, model: null, thinking: null },
            from: "operator",
            stage: null,
          },
        ]);
      const setWorkers = (workers: string) => {
        const database = new Database(huntPath(world));
        try {
          database
            .query("UPDATE intents SET workers = ? WHERE id = ?")
            .run(workers, intentId);
        } finally {
          database.close();
        }
      };
      setWorkers(pill("no-such-harness"));
      expect(await wakeOf(world, intentId)).toBe("released");
      const open = await intentOf(world, intentId);
      expect(open?.status).toBe("open");
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      expect((await chainKinds(world, intentId)).at(-1)).toBe(
        "intent.chain.paused",
      );
      const line = (await historyOf(world, intentId)).find((each) =>
        each.startsWith("The chain stopped: its worker was parked"),
      );
      expect(line).toStartWith(
        "The chain stopped: its worker was parked on its report and could not be woken with the verdict (",
      );
      expect(line).toEndWith(
        "It is open again; Resume in another worker… carries it on. The worker you start is told the verdict with its first message.",
      );
      // A bracket never closes on a full stop (F6c review 2, R2-n4).
      expect(line).not.toContain(".)");
      // Still owed: nobody was told. The page says so.
      const view = await viewOf(world, intentId);
      expect(view.parked).toBeUndefined();
      expect(view.reports?.[0]).toMatchObject({
        reportId,
        toldAttempt: null,
        verdictOwed: true,
      });
      // The operator fixes the worker and runs the intent: its worker is told.
      setWorkers(pill(null));
      const run = await startsIn(world, intentId);
      if (run._tag === "Failure") throw new Error(run.failure.detail);
      const opening = lastPrompt(world, run.success.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-attempt");
      expect(opening).toContain(
        `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nAn earlier worker on this intent submitted it. No worker was waiting for the verdict, so you are told in its place.`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      expect((await wakesOf(world))[0]).toMatchObject({
        deliveredTo: run.success.attemptId,
        deliveredBy: "fresh",
      });
      await release(world, run.success.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an intent whose worker is parked is not started by any route, and says why: Run this intent, Resume in another worker…; under a paused goal the wake waits, and is delivered once the goal runs again (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      const why = parkedClaimWords(started.attemptId);
      const run = await startsIn(world, intentId);
      expect(run._tag).toBe("Failure");
      if (run._tag === "Failure") {
        expect(run.failure.reason).toBe("intent_not_open");
        expect(run.failure.detail).toBe(
          `intent ${intentId} cannot be claimed: ${why}`,
        );
      }
      const resume = await resumeAt(world, intentId, started.attemptId);
      expect(resume._tag).toBe("Failure");
      if (resume._tag === "Failure") {
        expect(resume.failure.reason).toBe("intent_not_open");
        expect(resume.failure.detail).toBe(
          `intent ${intentId} cannot be resumed in another worker: ${why}`,
        );
      }
      expect(why).toContain("stop the parked worker first");
      // Nothing started, and the claim did not move.
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      expect((await intentOf(world, intentId))?.claimedByAttemptId).toBe(
        started.attemptId,
      );
      // The verdict lands while the goal is paused: the wake waits.
      await pauseGoal(world);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("waiting");
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      expect((await viewOf(world, intentId)).parked?.wakeDue).toBe(true);
      await pauseGoal(world, false);
      expect(await wakeOf(world, intentId)).toBe("woken");
      expect((await attemptsOf(world, intentId))[1]?.continues_attempt_id).toBe(
        started.attemptId,
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a wake takes a place under the target's Run at most: with none free the worker stays parked and the claim does not move; once one is free it is woken (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        Effect.gen(function* () {
          yield* store.saveTargetRunLimit(TARGET, 1);
          yield* store.addIntent(HOST, {
            operationId: "op-int-other",
            goalId: "goal-1",
            intentId: "int-other",
            question: "Is the export route rate limited?",
            anchorObservationIds: [],
            addressesDimension: null,
          });
        }),
      );
      // The parked worker holds no place: another intent's worker takes the only one.
      const other = await startsIn(world, "int-other");
      if (other._tag === "Failure") throw new Error(other.failure.detail);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("no_place");
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      expect((await intentOf(world, intentId))?.claimedByAttemptId).toBe(
        started.attemptId,
      );
      expect((await wakesOf(world))[0]?.deliveredTo).toBeNull();
      // The place comes free: the wake goes through.
      await observe(world, other.success.attemptId, "negative");
      await release(world, other.success.harnessSessionId);
      await until(
        () => intentOf(world, "int-other"),
        (intent) => intent?.status !== "claimed",
      );
      await until(runningOf.bind(null, world), (runs) => runs.length === 0);
      expect(await wakeOf(world, intentId)).toBe("woken");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Stop worker… on a parked attempt records the operator's stop and releases the claim; the review goes on, and its acceptance still completes the intent (F6c)", async () => {
    const world = newWorld();
    try {
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      // Nothing runs under it, so the ordinary stop has nothing to interrupt.
      const plain = await world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          Effect.result(s.stop(started.attemptId, "Enough.")),
        ),
      );
      expect(plain._tag).toBe("Failure");
      const stopped = await stopParkedOf(
        world,
        started.attemptId,
        "  Another worker should take it.  ",
      );
      expect(stopped).toMatchObject({
        attemptId: started.attemptId,
        targetId: TARGET,
        status: "succeeded",
      });
      const row = (await attemptsOf(world, intentId))[0];
      expect([row?.stopped_by, row?.stop_reason]).toEqual([
        "operator",
        "Another worker should take it.",
      ]);
      // Released as a stop releases it while a report is under review: held open for it.
      const open = await intentOf(world, intentId);
      expect(open?.status).toBe("open");
      expect((await chainKinds(world, intentId)).at(-1)).toBe(
        "intent.chain.triage_pending",
      );
      const view = await viewOf(world, intentId);
      expect(view.parked).toBeUndefined();
      expect(view.attemptList[0]?.parked).toBeUndefined();
      // A second Stop finds nothing parked, and is answered as a stop made twice (n3).
      expect(await stopParkedOf(world, started.attemptId)).toBeUndefined();
      expect(
        row === undefined || open === undefined
          ? undefined
          : parkedStopRefusal(row, open),
      ).toBe(
        "This parked worker was already stopped by you: its stop is recorded, and its intent was handed back. Nothing more was stopped, and your reason was not recorded.",
      );
      // The review goes on, and accepts: the intent completes Positive with its finding.
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      await afterTriage(world, intentId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "open",
      );
      expect(done?.status).toBe("completed_positive");
      expect(
        (await onStore(world, (store) => store.findingSummaries(TARGET))).map(
          (each) => each.findingId,
        ),
      ).toEqual(["F-1"]);
      // Nobody is woken for an acceptance that completed its intent.
      expect(await onStore(world, (store) => store.wakesDue())).toEqual([]);
      expect(
        await onStore(world, (store) => store.owedWakesOfIntent(intentId)),
      ).toEqual([]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Stop on a parked attempt whose report is then returned leaves the intent open for the operator, the verdict waiting on the goal page; after Reopen-style Run the fresh worker is told it (F6c)", async () => {
    const world = newWorld();
    try {
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await stopParkedOf(world, started.attemptId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      await afterTriage(world, intentId);
      const kinds = await until(
        () => chainKinds(world, intentId),
        (found) => found.at(-1) !== "intent.chain.triage_pending",
      );
      // The stop is what is left: the chain is paused, nothing completed, nobody woken.
      expect(kinds.at(-1)).toBe("intent.chain.paused");
      expect((await intentOf(world, intentId))?.status).toBe("open");
      expect(await wakeOf(world, intentId)).toBe("not_due");
      const waiting = (await viewOf(world, intentId)).reports?.[0];
      expect(waiting).toMatchObject({
        state: "returned",
        toldAttempt: null,
        verdictOwed: true,
      });
      const run = await startsIn(world, intentId);
      if (run._tag === "Failure") throw new Error(run.failure.detail);
      const opening = lastPrompt(world, run.success.harnessSessionId);
      expect(opening).toContain(
        `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.`,
      );
      expect(opening).toContain(
        "No worker was waiting for the verdict, so you are told in its place.",
      );
      const told = (await viewOf(world, intentId)).reports?.[0];
      expect(told?.toldAttempt).toEqual({
        attemptId: run.success.attemptId,
        number: 2,
        chainIndex: 0,
        by: "fresh",
      });
      expect(told?.verdictOwed).toBeUndefined();
      await release(world, run.success.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a goal that ends takes its parked attempts with it: nobody is woken again, the review still records its verdict, and an acceptance still completes the intent (F6c)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        Effect.asVoid(
          store.endGoal(HOST, {
            operationId: "op-end",
            goalId: "goal-1",
            status: "ended",
            endedBy: "operator",
            reason: "",
          }),
        ),
      );
      await world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.endGoalSessions({ targetId: TARGET, goalId: "goal-1" }),
        ),
      );
      // Its claim is let go as for a worker that is gone: held open for the report.
      const open = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(open?.status).toBe("open");
      expect((await chainKinds(world, intentId)).at(-1)).toBe(
        "intent.chain.triage_pending",
      );
      expect((await viewOf(world, intentId)).parked).toBeUndefined();
      // No summary was asked of a session that was ended when it was parked.
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        1,
      );
      // The verdict is still recorded, and accepted completes the intent.
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      expect(await wakeOf(world, intentId)).toBe("not_due");
      await afterTriage(world, intentId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "open",
      );
      expect(done?.status).toBe("completed_positive");
      expect((await attemptsOf(world, intentId)).length).toBe(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the owed verdict survives a restart: a server stopped between the verdict and the wake finds the parked attempt and its wake at its next start, and delivers it in the same session (F6c)", async () => {
    const base = mkdtempSync(join(tmpdir(), "bit-chain-"));
    directories.push(base);
    const first = newWorld(base);
    const { intentId, started, reportId } = await reportUnderReview(first);
    await release(first, started.harnessSessionId);
    const parked = await parkedOf(first, intentId);
    // The verdict is settled — and with it, in one transaction, the wake.
    await onStore(first, (store) =>
      runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
    );
    await first.runtime.dispose();
    const second = newWorld(base);
    try {
      second.fake.knobs.reopenable = true;
      second.fake.session(started.harnessSessionId).directory =
        parked.folder ?? "none";
      // The startup sweep drives the waiting chain: the attempt stays parked.
      await second.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.resumeChains([
            {
              targetId: TARGET,
              workspace: second.workspace,
              title: "bit: shop",
            },
          ]),
        ),
      );
      const held = await intentOf(second, intentId);
      expect([held?.status, held?.claimedByAttemptId]).toEqual([
        "claimed",
        started.attemptId,
      ]);
      expect(
        (await chainKinds(second, intentId)).filter(
          (kind) => kind === "intent.chain.parked",
        ),
      ).toHaveLength(1);
      // What the loop's first check reads, and delivers.
      expect(
        (await onStore(second, (store) => store.wakesDue())).map((wake) => [
          wake.reportId,
          wake.intentId,
          wake.parkedAttemptId,
        ]),
      ).toEqual([[reportId, intentId, started.attemptId]]);
      expect(await wakeOf(second, intentId)).toBe("woken");
      const woken = (await attemptsOf(second, intentId))[1];
      expect(woken?.continues_attempt_id).toBe(started.attemptId);
      expect(woken?.harness_session_id).toBe(started.harnessSessionId);
      const opening = lastPrompt(second, started.harnessSessionId);
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: returned by the reviewer · return 1 of 3.`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      expect((await wakesOf(second))[0]).toMatchObject({
        deliveredTo: woken?.id ?? "none",
        deliveredBy: "wake",
      });
      await release(second, started.harnessSessionId);
    } finally {
      await second.runtime.dispose();
    }
  });

  /* ── F6c fix 1 ──────────────────────────────────────────────────────────── */

  const countOf = (text: string, part: string) => text.split(part).length - 1;

  /** Puts one worker on the intent's chain, as its `workers` column holds it. */
  const setWorker = (
    world: World,
    intentId: string,
    worker: { definitionId?: string; harness?: string | null },
  ) => {
    const database = new Database(huntPath(world));
    try {
      database.query("UPDATE intents SET workers = ? WHERE id = ?").run(
        JSON.stringify([
          {
            definitionId: worker.definitionId ?? "worker",
            pill: {
              harness: worker.harness ?? null,
              model: null,
              thinking: null,
            },
            from: "operator",
            stage: null,
          },
        ]),
        intentId,
      );
    } finally {
      database.close();
    }
  };

  const wakeWaitsOf = (world: World, intentId: string) =>
    onStore(world, (store) =>
      Effect.map(store.intentEvents(intentId), (events) =>
        events.filter((event) => event.kind === WAKE_WAITING_KIND),
      ),
    );

  test("a verdict delivered to a worker that then died is not lost with it: the next worker's opening names the intent's last report and its verdict, notes in full, though nothing is owed; a wake that is itself the opening says its verdict once; once a newer report is submitted the old verdict is not said again (F6c fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world, 1);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      if (woken === undefined) throw new Error("no woken attempt");
      // The wake is this session's opening: the verdict it is owed, once, and not as a
      // repeat.
      const wakeOpening = lastPrompt(world, started.harnessSessionId);
      expect(countOf(wakeOpening, "VERDICT ON ")).toBe(1);
      expect(wakeOpening).not.toContain(VERDICT_TOLD_AGAIN_OWN);
      const delivered = {
        reportId,
        verdict: "returned",
        deliveredTo: woken.id,
        deliveredBy: "wake",
      } as const;
      expect(await wakesOf(world)).toEqual([delivered]);

      // The woken turn dies right after the message was taken: nothing was fixed.
      world.fake.session(started.harnessSessionId).outcome = "failed";
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (found) => found.length === 3,
      );
      const next = rows[2];
      if (next === undefined) throw new Error("no next worker");
      expect(next.chain_index).toBe(1);
      const session = next.harness_session_id ?? "";
      expect(session).not.toBe(started.harnessSessionId);
      const opening = await until(
        async () => lastPrompt(world, session),
        (text) => text !== "",
      );
      expect(splitKind(opening)).toBe("worker-handoff");
      expect(opening).toContain(
        `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nAn earlier worker on this intent submitted it. ${VERDICT_TOLD_AGAIN_BECAUSE} You carry the report on: its proofs are in that worker's attempt folder, named in your task.\nWhat to do now: The reviewer returned it with the notes below.`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      expect(countOf(opening, "VERDICT ON ")).toBe(1);
      // Nothing was owed, so nothing is marked: the wake's record stays the dead
      // worker's, and the page does not say this attempt was given a verdict it was owed.
      expect(await wakesOf(world)).toEqual([delivered]);
      const view = await viewOf(world, intentId);
      expect(view.attemptList[2]?.verdictsTold).toBeUndefined();
      expect(view.reports?.[0]?.toldAttempt).toMatchObject({
        attemptId: woken.id,
        by: "wake",
      });

      // It carries the report on and submits a newer one; parked on that, it is woken
      // with the newer verdict alone.
      await citedPositive(world, next.id);
      const caller = await callerOf(world, next.id);
      const newer = await onStore(world, (store) =>
        reportThrough(store, caller, ["185"], [["triage", "valid"]]),
      );
      await release(world, session);
      expect((await parkedOf(world, intentId)).id).toBe(next.id);
      await onStore(world, (store) =>
        runReportStage(
          store,
          newer.reportId,
          "review",
          "returned",
          "One more: the 403.",
        ),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const last = lastPrompt(world, session);
      expect(splitKind(last)).toBe("worker-session-resume");
      expect(countOf(last, "VERDICT ON ")).toBe(1);
      expect(last).toContain(
        `VERDICT ON YOUR REPORT ${newer.reportId}: returned by the reviewer`,
      );
      expect(last).not.toContain(`REPORT ${reportId}:`);
      expect(last).not.toContain(VERDICT_TOLD_AGAIN_OWN);
      await release(world, session);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a woken worker whose session is lost after the verdict reached it is told the verdict again when its session is reopened (Resume), as a repeat that bit sent it before and it may not have arrived (F6c review 2, R2-n2); and it is told its session went, not that bit's server stopped (F6c fix 1, L1 and n1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      if (woken === undefined) throw new Error("no woken attempt");
      // Its process is gone mid-turn: the harness has no outcome to give.
      world.fake.session(started.harnessSessionId).outcome = undefined as never;
      await release(world, started.harnessSessionId);
      const open = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(open?.status).toBe("open");
      const lost = (await attemptsOf(world, intentId))[1];
      expect([lost?.status, lost?.parked_at]).toEqual(["uncertain", null]);
      expect(
        await onStore(world, (store) => store.attemptSettledBy(woken.id)),
      ).toBe("supervisor");

      const resumed = await resumedOk(world, intentId, woken.id);
      expect(resumed.harnessSessionId).toBe(started.harnessSessionId);
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-session-resume");
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: returned by the reviewer · return 1 of 3.\n${VERDICT_TOLD_AGAIN_OWN}\nWhat to do now: The reviewer returned it with the notes below.`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      expect(countOf(opening, "VERDICT ON ")).toBe(1);
      // n1: only its session went.
      expect(opening).toContain(
        "your session stopped answering while you worked — its process ended, or its harness could not be reached — and bit did not learn how your last turn ended; bit's server did not stop, and has now reopened the session",
      );
      expect(opening).not.toContain("bit's server stopped");
      // The wake's record is unchanged: it was delivered once, to the woken attempt.
      expect(await wakesOf(world)).toEqual([
        {
          reportId,
          verdict: "returned",
          deliveredTo: woken.id,
          deliveredBy: "wake",
        },
      ]);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a woken worker that ends its turn without acting leaves the chain with nothing to derive, and the intent's history says which report and verdict nobody took up — not that nothing was recorded; the worker the operator then runs is told the verdict (F6c fix 1, L1 and n4)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      // It reads the verdict and ends its turn: no new report, no end_attempt.
      await release(world, started.harnessSessionId);
      const open = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(open?.status).toBe("open");
      expect((await chainKinds(world, intentId)).at(-1)).toBe(
        "intent.chain.no_result",
      );
      const history = await historyOf(world, intentId);
      expect(history).toContain(
        `Its last worker ended with no outcome to derive: its report ${reportId} was returned, and no worker took the verdict up. It is open again. The next worker you start on it is told the verdict with its first message.`,
      );
      expect(history.join("\n")).not.toContain("nothing was recorded");
      // The operator runs it again: a fresh worker, told the verdict that still stands.
      const run = await startsIn(world, intentId);
      if (run._tag === "Failure") throw new Error(run.failure.detail);
      const opening = lastPrompt(world, run.success.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-attempt");
      expect(opening).toContain(
        `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nAn earlier worker on this intent submitted it. ${VERDICT_TOLD_AGAIN_BECAUSE}`,
      );
      expect(opening).toContain(`The notes, in full:\n${RETURN_NOTES}`);
      expect(countOf(opening, "VERDICT ON ")).toBe(1);
      await release(world, run.success.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("after its goal ended, an intent whose parked worker's report is then returned does not say nothing was recorded: its history names the report and the verdict nobody took up, and promises no next worker (F6c fix 1, n4)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        Effect.asVoid(
          store.endGoal(HOST, {
            operationId: "op-end",
            goalId: "goal-1",
            status: "ended",
            endedBy: "operator",
            reason: "",
          }),
        ),
      );
      await world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.endGoalSessions({ targetId: TARGET, goalId: "goal-1" }),
        ),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      // The review still records its verdict; nobody is left to wake.
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("not_due");
      await afterTriage(world, intentId);
      const kinds = await until(
        () => chainKinds(world, intentId),
        (found) => found.at(-1) !== "intent.chain.triage_pending",
      );
      expect(kinds.at(-1)).toBe("intent.chain.no_result");
      const history = await historyOf(world, intentId);
      expect(history).toContain(
        `Its last worker ended with no outcome to derive: its report ${reportId} was returned, and no worker took the verdict up. It is open again.`,
      );
      expect(history.join("\n")).not.toContain("nothing was recorded");
      expect(history.join("\n")).not.toContain("The next worker you start");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an intent that completed takes its report's verdict with it: after a Reopen the fresh worker's opening names no verdict of the earlier life (F6c fix 1, L1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      if (woken === undefined) throw new Error("no woken attempt");
      // The woken worker gives the claim up: it ends Negative, and the intent completes.
      const caller = await callerOf(world, woken.id);
      const ended = await onStore(world, (store) =>
        Effect.result(
          store.recordAttemptEnd(caller, {
            operationId: `end-${woken.id}`,
            verdict: "negative",
            findingResult: "markers_absent",
            reason: "The reviewer is right: 185 shows B's own data.",
            handoffSummary: SUMMARY,
          }),
        ),
      );
      expect(
        ended._tag === "Failure" ? ended.failure : undefined,
      ).toBeUndefined();
      await announceEnd(world, woken.id);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_negative");
      await Bun.sleep(5);
      await onStore(world, (store) => store.reopenIntent(HOST, intentId));
      const run = await startsIn(world, intentId);
      if (run._tag === "Failure") throw new Error(run.failure.detail);
      const opening = lastPrompt(world, run.success.harnessSessionId);
      expect(opening).not.toContain("VERDICT ON ");
      expect(opening).not.toContain(reportId);
      await release(world, run.success.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a later park of the same worker: its wake's waiting sentence is its own — an earlier park's is not shown for it — and the same sentence is written again when the new wake waits (F6c review 2, R2-n5: R7, R11)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      world.fake.knobs.failCreate = true;
      expect(await wakeOf(world, intentId)).toBe("waiting");
      const first = await wakeWaitsOf(world, intentId);
      expect(first).toHaveLength(1);
      const [firstWait] = first;
      if (firstWait === undefined) throw new Error("no waiting row");
      const sentence = (firstWait.payload as { detail: string }).detail;
      world.fake.knobs.failCreate = false;
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId)).at(-1);
      if (woken === undefined) throw new Error("no woken attempt");
      expect(woken.harness_session_id).toBe(started.harnessSessionId);

      // It submits again and its turn ends: parked a second time, on the newer report.
      const caller = await callerOf(world, woken.id);
      const newer = await onStore(world, (store) =>
        reportThrough(store, caller, ["185"], [["triage", "valid"]]),
      );
      await release(world, started.harnessSessionId);
      expect((await parkedOf(world, intentId)).id).toBe(woken.id);
      await onStore(world, (store) =>
        runReportStage(store, newer.reportId, "review", "returned", "More."),
      );
      // R11: the first park's waiting line is not this park's reason.
      const due = (await viewOf(world, intentId)).parked;
      expect([due?.attemptId, due?.wakeDue, due?.wakeHeldBy]).toEqual([
        woken.id,
        true,
        undefined,
      ]);
      // R7: the same sentence, for this park, is said again — in the history and on the page.
      world.fake.knobs.failCreate = true;
      expect(await wakeOf(world, intentId)).toBe("waiting");
      const waits = await wakeWaitsOf(world, intentId);
      expect(waits).toHaveLength(2);
      expect(
        (waits[1]?.payload as { detail: string } | undefined)?.detail,
      ).toBe(sentence);
      expect((await viewOf(world, intentId)).parked?.wakeHeldBy).toEqual({
        reason: "could_not_start",
        detail: sentence,
      });
      world.fake.knobs.failCreate = false;
      expect(await wakeOf(world, intentId)).toBe("woken");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a woken attempt that submitted a report of its own and was parked on it is handed on as having submitted it, though its session was opened by an earlier attempt (F6c review 2, R2-n5: R12)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world, 1);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      if (woken === undefined) throw new Error("no woken attempt");
      // Its report: submitted by the woken attempt, in the session attempt 1 opened.
      const caller = await callerOf(world, woken.id);
      const newer = await onStore(world, (store) =>
        reportThrough(store, caller, ["185"], [["triage", "valid"]]),
      );
      const stored = await onStore(world, (store) =>
        store.reportsOfIntent(intentId),
      );
      expect(
        stored
          .filter((each) => each.reportId === newer.reportId)
          .map((each) => [each.attemptId, each.sessionAttemptId]),
      ).toEqual([[woken.id, started.attemptId]]);
      await release(world, started.harnessSessionId);
      expect((await parkedOf(world, intentId)).id).toBe(woken.id);
      // Its session is gone when the verdict comes: a fresh worker is told in its place.
      world.fake.knobs.reopenable = false;
      await onStore(world, (store) =>
        runReportStage(store, newer.reportId, "review", "returned", "More."),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const fresh = (await attemptsOf(world, intentId)).at(-1);
      if (fresh === undefined || fresh.id === woken.id)
        throw new Error("no fresh attempt");
      expect(fresh.harness_session_id).not.toBe(started.harnessSessionId);
      const task = await taskOf(world, fresh.id);
      expect(task).toContain(
        `Attempt 2 (${woken.id}) on this intent ended with a report submitted, before it gave its own verdict on the intent.`,
      );
      expect(task).not.toContain("with no result recorded");
      await release(world, fresh.harness_session_id ?? "");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a dismissal stands as a returned verdict does: a woken worker whose session is then lost is told the triager's dismissal again when it is resumed (F6c review 2, R2-n5: R15b)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId } = await kindIntent(world, "finding");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      // Submitted, and its turn ends while the triager still has it.
      const { reportId } = await onStore(world, (store) =>
        reportThrough(store, caller, ["185"], []),
      );
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(
          store,
          reportId,
          "triage",
          "dismissed",
          "185 shows A's own invoice.",
        ),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      if (woken === undefined) throw new Error("no woken attempt");
      expect(lastPrompt(world, started.harnessSessionId)).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: dismissed by the triager`,
      );
      // Its process is gone mid-turn, before it did anything about it.
      world.fake.session(started.harnessSessionId).outcome = undefined as never;
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      await resumedOk(world, intentId, woken.id);
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: dismissed by the triager`,
      );
      expect(opening).toContain(VERDICT_TOLD_AGAIN_OWN);
      expect(countOf(opening, "VERDICT ON ")).toBe(1);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a wake that cannot start for a cause that may pass — its harness does not answer — leaves the worker parked, says why once in the intent's history and on the page, and goes through when it is tried again (F6c fix 1, L2)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      const parked = await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      // Due, and nothing known to stand in the way: the page gives no reason yet.
      const due = (await viewOf(world, intentId)).parked;
      expect([due?.wakeDue, due?.wakeHeldBy]).toEqual([true, undefined]);
      world.fake.knobs.failCreate = true;
      expect(await wakeOf(world, intentId)).toBe("waiting");
      // Still parked, the claim still its own, the verdict still owed.
      const held = await intentOf(world, intentId);
      expect([held?.status, held?.claimedByAttemptId]).toEqual([
        "claimed",
        started.attemptId,
      ]);
      expect((await wakesOf(world))[0]?.deliveredTo).toBeNull();
      expect(await onStore(world, (store) => store.wakesDue())).toHaveLength(1);
      const waits = await wakeWaitsOf(world, intentId);
      expect(waits).toHaveLength(1);
      const payload = waits[0]?.payload as {
        attemptId: string;
        reason: string;
        detail: string;
        reports: string[];
      };
      expect([payload.attemptId, payload.reports]).toEqual([
        started.attemptId,
        [reportId],
      ]);
      expect(payload.reason).not.toBe("target_at_capacity");
      expect(payload.detail).not.toBe("");
      // The page says the actual reason, and not "a place".
      const view = (await viewOf(world, intentId)).parked;
      expect(view).toEqual({
        attemptId: started.attemptId,
        reportId,
        with: "reviewer",
        wakeDue: true,
        wakeHeldBy: { reason: "could_not_start", detail: payload.detail },
        since: parked.parked_at ?? 0,
      });
      const line = (await historyOf(world, intentId)).find((each) =>
        each.startsWith("bit could not wake its parked worker"),
      );
      expect(line).toStartWith(
        "bit could not wake its parked worker with the verdict yet: ",
      );
      expect(line).toEndWith(" It tries again by itself.");
      // Tried again while the harness is still down: the same sentence is not written
      // a second time.
      expect(await wakeOf(world, intentId)).toBe("waiting");
      expect(await wakeWaitsOf(world, intentId)).toHaveLength(1);
      // Each try that reached the harness left its own failed row, as any start that
      // fails after its row is written does (fix 2, M-1); the claim went back each time.
      expect(
        (await attemptsOf(world, intentId)).map((row) => row.status),
      ).toEqual(["succeeded", "failed", "failed"]);
      expect((await intentOf(world, intentId))?.claimedByAttemptId).toBe(
        started.attemptId,
      );
      // The harness answers again: the retry wakes it, in its own session.
      world.fake.knobs.failCreate = false;
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId)).at(-1);
      expect(woken?.continues_attempt_id).toBe(started.attemptId);
      expect(woken?.harness_session_id).toBe(started.harnessSessionId);
      expect((await wakesOf(world))[0]).toMatchObject({
        deliveredTo: woken?.id ?? "none",
        deliveredBy: "wake",
      });
      expect((await viewOf(world, intentId)).parked).toBeUndefined();
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a wake with no place under Run at most says so on the page, and writes no 'could not wake' line: the place is the reason (F6c fix 1, L2)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        Effect.gen(function* () {
          yield* store.saveTargetRunLimit(TARGET, 1);
          yield* store.addIntent(HOST, {
            operationId: "op-int-other",
            goalId: "goal-1",
            intentId: "int-other",
            question: "Is the export route rate limited?",
            anchorObservationIds: [],
            addressesDimension: null,
          });
        }),
      );
      const other = await startsIn(world, "int-other");
      if (other._tag === "Failure") throw new Error(other.failure.detail);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect((await viewOf(world, intentId)).parked?.wakeHeldBy).toEqual({
        reason: "no_place",
      });
      expect(await wakeOf(world, intentId)).toBe("no_place");
      expect(await wakeWaitsOf(world, intentId)).toEqual([]);
      expect((await viewOf(world, intentId)).parked?.wakeHeldBy).toEqual({
        reason: "no_place",
      });
      await observe(world, other.success.attemptId, "negative");
      await release(world, other.success.harnessSessionId);
      await until(
        () => intentOf(world, "int-other"),
        (intent) => intent?.status !== "claimed",
      );
      await until(runningOf.bind(null, world), (runs) => runs.length === 0);
      expect((await viewOf(world, intentId)).parked?.wakeHeldBy).toBe(
        undefined,
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test.each([
    ["returned", "open"],
    ["accepted", "completed_positive"],
  ] as const)(
    "a wake that can never start — its worker definition is gone from the target's set — does not wait for ever: on a %s report the claim is let go and the intent is %s (F6c fix 1, L2)",
    async (verdict, status) => {
      const world = newWorld();
      try {
        world.fake.knobs.reopenable = true;
        const { intentId, started, reportId } = await reportUnderReview(world);
        await release(world, started.harnessSessionId);
        await parkedOf(world, intentId);
        await onStore(world, (store) =>
          verdict === "returned"
            ? runReportStage(
                store,
                reportId,
                "review",
                "returned",
                RETURN_NOTES,
              )
            : runReportStage(store, reportId, "review", "accepted"),
        );
        // Its definition was removed while it was parked: no retry brings it back.
        setWorker(world, intentId, { definitionId: "no-such-worker" });
        expect(await wakeOf(world, intentId)).toBe("released");
        expect((await intentOf(world, intentId))?.status).toBe(status);
        expect((await attemptsOf(world, intentId)).length).toBe(1);
        expect(await wakeWaitsOf(world, intentId)).toEqual([]);
        expect(await wakeOf(world, intentId)).toBe("not_due");
        const view = await viewOf(world, intentId);
        expect(view.parked).toBeUndefined();
        if (verdict === "returned") {
          // Open for the operator, the verdict still owed to the worker they start.
          expect((await chainKinds(world, intentId)).at(-1)).toBe(
            "intent.chain.paused",
          );
          const line = (await historyOf(world, intentId)).find((each) =>
            each.startsWith("The chain stopped: its worker was parked"),
          );
          expect(line).toContain("no-such-worker");
          expect(line).toEndWith(
            "The worker you start is told the verdict with its first message.",
          );
          expect(view.reports?.[0]).toMatchObject({
            reportId,
            toldAttempt: null,
            verdictOwed: true,
          });
          setWorker(world, intentId, {});
          const run = await startsIn(world, intentId);
          if (run._tag === "Failure") throw new Error(run.failure.detail);
          const opening = lastPrompt(world, run.success.harnessSessionId);
          expect(opening).toContain(
            `VERDICT ON REPORT ${reportId}: returned by the reviewer · return 1 of 3.\nAn earlier worker on this intent submitted it. No worker was waiting for the verdict, so you are told in its place.`,
          );
          expect(countOf(opening, "VERDICT ON ")).toBe(1);
          await release(world, run.success.harnessSessionId);
        } else {
          expect(
            (
              await onStore(world, (store) => store.findingSummaries(TARGET))
            ).map((each) => each.findingId),
          ).toEqual(["F-1"]);
          // The history says its worker was not told, and why (F6c fix 1, n7).
          const done = (await historyOf(world, intentId)).at(-1) ?? "";
          expect(done).toStartWith(
            `Completed · Positive: its outcome derived from its observations; every worker session was ended. Its parked worker was not woken with the verdict on ${reportId} (accepted): it could not be started (`,
          );
          expect(done).toContain("no-such-worker");
          expect(done).not.toContain(".)");
          expect(done).toEndWith(
            "). The acceptance completed the intent all the same; the worker had only its own end left to give.",
          );
        }
      } finally {
        await world.runtime.dispose();
      }
    },
  );

  test("an accepted report whose parked session will not reopen starts no fresh worker — the acceptance completes the intent — and the history says the worker was not woken, and why; a woken worker's completion says no such thing (F6c fix 1, n7)", async () => {
    const world = newWorld();
    try {
      // The fake harness does not hold the session any more (`reopenable` stays false).
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      expect(await wakeOf(world, intentId)).toBe("released");
      expect((await intentOf(world, intentId))?.status).toBe(
        "completed_positive",
      );
      // No fresh worker, and no attempt row for the start that was refused.
      expect((await attemptsOf(world, intentId)).length).toBe(1);
      const history = await historyOf(world, intentId);
      const done = history.at(-1) ?? "";
      expect(done).toStartWith(
        `Completed · Positive: its outcome derived from its observations; every worker session was ended. Its parked worker was not woken with the verdict on ${reportId} (accepted): it could not be started (`,
      );
      // Why: the harness's own words for a session it no longer holds.
      const why = done.slice(
        done.indexOf("it could not be started (") +
          "it could not be started (".length,
        done.lastIndexOf("). The acceptance completed"),
      );
      expect(why.length).toBeGreaterThan(10);
      expect(done).not.toContain(".)");
      expect(why).toContain(started.harnessSessionId);
      expect(countOf(history.join("\n"), "was not woken")).toBe(1);
    } finally {
      await world.runtime.dispose();
    }

    // Woken in its own session, the completion has nothing to add.
    const woken = newWorld();
    try {
      woken.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(woken);
      await release(woken, started.harnessSessionId);
      await parkedOf(woken, intentId);
      await onStore(woken, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      expect(await wakeOf(woken, intentId)).toBe("woken");
      await release(woken, started.harnessSessionId);
      await until(
        () => intentOf(woken, intentId),
        (intent) => intent?.status === "completed_positive",
      );
      expect((await historyOf(woken, intentId)).at(-1)).toBe(
        "Completed · Positive: its outcome derived from its observations; every worker session was ended.",
      );
    } finally {
      await woken.runtime.dispose();
    }
  });

  test("a second worker that ends its own attempt while the first worker's report is still checked is not parked: an ended attempt is done, so its end stands, the report holds the intent open, and nobody is woken into a session whose attempt has ended (F6c review 1, L3)", async () => {
    const world = newWorld();
    try {
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      // The operator stops the parked worker and puts another on the intent.
      await stopParkedOf(world, started.attemptId, "Try another worker.");
      await until(
        () => chainKinds(world, intentId),
        (kinds) => kinds.includes("intent.chain.triage_pending"),
      );
      const second = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // The report in flight is not its session's, so its own end is taken.
      const caller = await callerOf(world, second.attemptId);
      const ended = await onStore(world, (store) =>
        Effect.result(
          store.recordAttemptEnd(caller, {
            operationId: `end-${second.attemptId}`,
            verdict: "inconclusive",
            inconclusiveReason: "out_of_time",
            findingResult: "inconclusive",
            reason: `Report ${reportId} is still with the reviewer.`,
            handoffSummary: SUMMARY,
          }),
        ),
      );
      expect(
        ended._tag === "Failure" ? ended.failure : undefined,
      ).toBeUndefined();
      await announceEnd(world, second.attemptId);
      const open = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(open?.status).toBe("open");
      const row = (await attemptsOf(world, intentId))[1];
      expect([row?.id, row?.parked_at, row?.end_verdict]).toEqual([
        second.attemptId,
        null,
        "inconclusive",
      ]);
      expect(
        (await chainKinds(world, intentId)).filter(
          (kind) => kind === "intent.chain.parked",
        ),
      ).toHaveLength(1);
      expect((await viewOf(world, intentId)).parked).toBeUndefined();
      // The verdict comes in: no attempt is parked, so there is nobody to wake.
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "accepted"),
      );
      expect(await onStore(world, (store) => store.wakesDue())).toEqual([]);
      expect(await wakeOf(world, intentId)).toBe("not_due");
      await afterTriage(world, intentId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "open",
      );
      expect(done?.status).toBe("completed_positive");
      expect((await attemptsOf(world, intentId)).length).toBe(2);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a fact approved while a worker is parked does not reach the woken attempt: it carries the parked attempt on, in a session that still holds the old system prompt, so it keeps that attempt's facts revision (F6c review 1, L3)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      const parked = await parkedOf(world, intentId);
      expect(parked.facts_revision).toBe(0);
      // Approved while it waits for its verdict.
      await onStore(world, (store) => store.writeFact(TARGET, "FACT ONE."));
      expect(await onStore(world, (store) => store.factsRevision(TARGET))).toBe(
        1,
      );
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[1];
      expect(woken?.continues_attempt_id).toBe(started.attemptId);
      expect(woken?.facts_revision).toBe(0);
      const prompt = idsOut(
        world.fake.session(started.harnessSessionId).systemPrompt ?? "",
      );
      expect(prompt).toContain(bodiesBlock([], 0));
      expect(prompt).not.toContain("FACT ONE.");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker whose session is lost while its report is checked is parked all the same, and neither the history nor its wake says its turn ended: the session went, and bit's server did not stop (F6c fix 1, n1)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      // Its process dies while the report is with the reviewer.
      world.fake.session(started.harnessSessionId).outcome = undefined as never;
      await release(world, started.harnessSessionId);
      const parked = await parkedOf(world, intentId);
      expect(parked.status).toBe("uncertain");
      const history = await historyOf(world, intentId);
      expect(history).toContain(
        `Worker 1's session ended without bit learning how its last turn went, while its report ${reportId} is being checked. bit parked the attempt: it keeps the intent, takes no place under Run at most, and bit wakes its session with the verdict.`,
      );
      expect(history.join("\n")).not.toContain("turn ended while");
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(opening).toContain(
        "your session stopped answering while your report was being checked — its process ended, or its harness could not be reached — and bit did not learn how your last turn ended, so bit parked the attempt; the verdict is in now, and bit has reopened the session to give it to you",
      );
      expect(opening).not.toContain("bit's server stopped");
      expect(opening).not.toContain("your turn ended while your report");
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: returned by the reviewer · return 1 of 3.`,
      );
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Stop on a parked worker that was already stopped, and on one bit woke meanwhile, has words that fit: neither is 'nothing running that the server stopped' (F6c fix 1, n3)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId, started, reportId } = await reportUnderReview(world);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      const wordsFor = async (attemptId: string) => {
        const row = (await attemptsOf(world, intentId)).find(
          (each) => each.id === attemptId,
        );
        const intent = await intentOf(world, intentId);
        if (row === undefined || intent === undefined)
          throw new Error("no row");
        return parkedStopRefusal(row, intent);
      };
      // Parked, and not stopped: were a stop to fail now, it says so.
      expect(await wordsFor(started.attemptId)).toStartWith(
        "This worker is parked, and bit could not record its stop just now.",
      );
      await onStore(world, (store) =>
        runReportStage(store, reportId, "review", "returned", RETURN_NOTES),
      );
      expect(await wakeOf(world, intentId)).toBe("woken");
      // Woken: a Stop aimed at the parked attempt finds it parked no more.
      expect(await stopParkedOf(world, started.attemptId)).toBeUndefined();
      expect(await wordsFor(started.attemptId)).toBe(
        `This worker is no longer parked: bit woke its session meanwhile, or its intent was handed on. Nothing was stopped under ${started.attemptId}. If a worker of the intent runs now, stop that one.`,
      );
      // The woken attempt was never parked: the running-attempt answer stands.
      const woken = (await attemptsOf(world, intentId))[1];
      expect(await wordsFor(woken?.id ?? "")).toBeUndefined();
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a report accepted after its parked worker was stopped and another attempt ran still completes the intent Positive, once, with one finding; a Reopen starts over without it (F6b-2 review 1, M2; F6c)", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "finding");
      const first = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, first.attemptId);
      const caller = await callerOf(world, first.attemptId);
      // Its review failed: the report waits for the operator.
      const waiting = await onStore(world, (store) =>
        Effect.gen(function* () {
          const report = yield* reportThrough(store, caller, ["185"], []);
          yield* store.failReportStage(
            report.reportId,
            "review",
            "3 review runs ended without a verdict",
          );
          return report.reportId;
        }),
      );
      // Its worker cannot end the attempt on it (F6c): it ends its turn, and is parked.
      const refused = await onStore(world, (store) =>
        Effect.flip(
          store.recordAttemptEnd(caller, {
            operationId: `end-${first.attemptId}`,
            verdict: "inconclusive",
            inconclusiveReason: "out_of_time",
            findingResult: "inconclusive",
            reason: `Report ${waiting} waits for the operator.`,
            handoffSummary: SUMMARY,
          }),
        ),
      );
      expect((refused as { detail: string }).detail).toBe(
        reportHeldEndRefusal({ id: waiting, state: "review_failed" }),
      );
      await release(world, first.harnessSessionId);
      await parkedOf(world, intentId);
      // The operator stops the parked worker to put another on the intent: the claim is
      // released, and the report — still theirs to decide — holds the intent open.
      await stopParkedOf(world, first.attemptId, "Try another worker.");
      await until(
        () => chainKinds(world, intentId),
        (kinds) => kinds.includes("intent.chain.triage_pending"),
      );
      // The operator is told, in the intent's history: which report, and what moves it.
      const history = await historyOf(world, intentId);
      expect(history).toContain(
        `Its worker finished, and report ${waiting} could not be checked and waits for your decision, so the intent stays open: no outcome is recorded until you decide it. Re-run its check, or decide it yourself, on its card.`,
      );
      expect(history.join("\n")).not.toContain("Re-triage");
      expect(history.join("\n")).not.toContain("awaiting triage");
      // The operator starts another run on the held intent. It records nothing, and its
      // turn ends: the intent's report is still in flight, so it is parked on it too.
      const second = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      expect(second.attemptId).not.toBe(first.attemptId);
      await release(world, second.harnessSessionId);
      expect((await parkedOf(world, intentId)).id).toBe(second.attemptId);
      // Then the operator accepts the first attempt's report.
      const move = await onStore(world, (store) =>
        store.decideReport(
          TARGET,
          waiting,
          { action: "accept" },
          (id) => `/fixture/findings/${id}/proofs`,
        ),
      );
      expect(move.findingId).toBe("F-1");
      // The wake is owed to the attempt parked on the intent now — the second. Its
      // session is not one this harness still holds, and an acceptance leaves a fresh
      // worker nothing to do: the intent completes on the report, with no third attempt.
      expect(
        (await onStore(world, (store) => store.wakesDue())).map((wake) => [
          wake.reportId,
          wake.attemptId,
        ]),
      ).toEqual([[waiting, second.attemptId]]);
      expect(await wakeOf(world, intentId)).toBe("released");
      const done = await intentOf(world, intentId);
      expect(done?.status).toBe("completed_positive");
      const kinds = await chainKinds(world, intentId);
      expect(kinds.filter((kind) => kind === "intent.completed")).toEqual([
        "intent.completed",
      ]);
      expect(
        (await onStore(world, (store) => store.findingSummaries(TARGET))).map(
          (each) => each.findingId,
        ),
      ).toEqual(["F-1"]);
      expect((await attemptsOf(world, intentId)).length).toBe(2);

      // Reopened, a third run that records nothing is not confirmed by the old report: the
      // completion above counted it.
      await onStore(world, (store) => store.reopenIntent(HOST, intentId));
      const third = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await release(world, third.harnessSessionId);
      const again = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(again?.status).not.toBe("completed_positive");
      expect(
        (await chainKinds(world, intentId)).filter(
          (kind) => kind === "intent.completed",
        ).length,
      ).toBe(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker woken with an acceptance of a report another worker of its intent submitted ends Positive on it: the intent's accepted report counts whoever submitted it, and stands for the positive observation this session never recorded (F6c)", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "finding");
      const first = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, first.attemptId);
      const caller = await callerOf(world, first.attemptId);
      const waiting = await onStore(world, (store) =>
        Effect.gen(function* () {
          const report = yield* reportThrough(store, caller, ["185"], []);
          yield* store.failReportStage(
            report.reportId,
            "review",
            "3 review runs ended without a verdict",
          );
          return report.reportId;
        }),
      );
      await release(world, first.harnessSessionId);
      await parkedOf(world, intentId);
      await stopParkedOf(world, first.attemptId, "Try another worker.");
      await until(
        () => chainKinds(world, intentId),
        (kinds) => kinds.includes("intent.chain.triage_pending"),
      );
      // A second worker, in a session of its own: it records nothing, submits nothing,
      // and its turn ends while the first worker's report is still the operator's.
      const second = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      expect(second.harnessSessionId).not.toBe(first.harnessSessionId);
      await release(world, second.harnessSessionId);
      expect((await parkedOf(world, intentId)).id).toBe(second.attemptId);
      await onStore(world, (store) =>
        store.decideReport(
          TARGET,
          waiting,
          { action: "accept" },
          (id) => `/fixture/findings/${id}/proofs`,
        ),
      );
      // This time its session reopens: it is woken with the acceptance.
      world.fake.knobs.reopenable = true;
      expect(await wakeOf(world, intentId)).toBe("woken");
      const woken = (await attemptsOf(world, intentId))[2];
      if (woken === undefined) throw new Error("no woken attempt");
      expect([woken.continues_attempt_id, woken.harness_session_id]).toEqual([
        second.attemptId,
        second.harnessSessionId,
      ]);
      expect(lastPrompt(world, second.harnessSessionId)).toContain(
        `VERDICT ON REPORT ${waiting}: accepted by the operator · stored as F-1.\nAn earlier worker on this intent submitted it.`,
      );
      // Neither the report nor any positive observation is this session's: both are the
      // first worker's. The end is taken all the same.
      const again = await callerOf(world, woken.id);
      const ended = await onStore(world, (store) =>
        Effect.result(
          store.recordAttemptEnd(again, {
            operationId: `end-${woken.id}`,
            verdict: "positive",
            findingResult: "confirmed",
            reason: "Report accepted as F-1.",
          }),
        ),
      );
      expect(
        ended._tag === "Failure" ? ended.failure : undefined,
      ).toBeUndefined();
      await announceEnd(world, woken.id);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_positive");
      expect(
        (await chainKinds(world, intentId)).filter(
          (kind) => kind === "intent.completed",
        ),
      ).toEqual(["intent.completed"]);
      expect(
        (await onStore(world, (store) => store.findingSummaries(TARGET))).map(
          (each) => each.findingId,
        ),
      ).toEqual(["F-1"]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a report still under review is named in the message after a compaction; one with an untold verdict says so (F6b-1, the PC contributor)", async () => {
    const world = newWorld();
    try {
      const { intentId } = await kindIntent(world, "finding");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      const { reportId } = await onStore(world, (store) =>
        reportThrough(store, caller, ["185"], []),
      );
      await Bun.sleep(30);
      await compacted(world, started.harnessSessionId, "cmp-r1");
      const first = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 1,
      );
      expect(first[0]?.text).toContain(
        `YOUR REPORT ${reportId} IS UNDER REVIEW. Call await_report_verdict with report_id ${reportId}`,
      );
      // Its verdict lands and is never collected: the next compaction says it is there.
      await onStore(world, (store) =>
        Effect.gen(function* () {
          for (const [stage, verdict] of [
            ["triage", "valid"],
            ["review", "returned"],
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
              reason: "Export the response to 185 as a proof.",
              cause: null,
            });
            yield* store.finishReportRun(runId);
            yield* store.settleReportRun(runId, (id) => `/f/${id}`);
          }
        }),
      );
      await compacted(world, started.harnessSessionId, "cmp-r2");
      const second = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 2,
      );
      expect(second[1]?.text).toContain(
        `YOUR REPORT ${reportId} HAS A VERDICT you have not read`,
      );
      // Collected: the third says nothing of it.
      await onStore(world, (store) =>
        store.markWakesDelivered([reportId], {
          attemptId: started.attemptId,
          by: "await",
        }),
      );
      await compacted(world, started.harnessSessionId, "cmp-r3");
      const third = await until(
        async () => afterCompactionOf(world, started.harnessSessionId),
        (sent) => sent.length === 3,
      );
      expect(third[2]?.text).not.toContain("YOUR REPORT");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker wound down by its goal's Pause while a verdict on its report is unread is parked on it; once the goal runs again it is woken in its session, told the pause's story and the verdict in full (F6b-1's resume header, now F6c's wake)", async () => {
    const world = newWorld();
    try {
      world.fake.knobs.reopenable = true;
      const { intentId } = await kindIntent(world, "finding");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await citedPositive(world, started.attemptId);
      const caller = await callerOf(world, started.attemptId);
      const { reportId } = await onStore(world, (store) =>
        reportThrough(
          store,
          caller,
          ["185"],
          [
            ["triage", "valid"],
            ["review", "returned"],
          ],
        ),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await parkedOf(world, intentId);
      expect((await intentOf(world, intentId))?.status).toBe("claimed");
      // Paused: the wake waits.
      expect(await wakeOf(world, intentId)).toBe("waiting");
      await pauseGoal(world, false);
      expect(await wakeOf(world, intentId)).toBe("woken");
      const opening = lastPrompt(world, started.harnessSessionId);
      expect(splitKind(opening)).toBe("worker-session-resume");
      expect(opening).toContain(
        `VERDICT ON YOUR REPORT ${reportId}: returned by the reviewer · return 1 of 3.`,
      );
      expect(opening).toContain(
        "the operator paused this goal and you wound down; the operator has now resumed it",
      );
      // The verdict itself is there: the old line that only pointed at it is not.
      expect(opening).not.toContain("HAS A VERDICT you have not read");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});
