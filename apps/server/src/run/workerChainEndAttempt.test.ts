/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): end_attempt, the worker's own verdict:
 * its rules, how it ends the session, and that bit sees every one.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, PubSub, Stream } from "effect";
import { intentViewsOf } from "../http/intentViews";
import { attemptWire } from "../mcp/attemptReads";
import { ObservationStore } from "../persistence/store";
import { buildGoalBriefing } from "../briefing/goalBriefing";
import { RunNarrations } from "./narration";
import { BIT_ENDED_TURN_TEXT } from "./attemptNarration";
import { whatChangedOf } from "../plan/planSupervisor";
import { RunSupervisor } from "./supervisor";
import { renderWhatChanged } from "@bit/prompts";
import {
  announceEnd,
  askWindDown,
  attemptsOf,
  directories,
  endIt,
  eventsOf,
  historyOf,
  input,
  intentOf,
  messageWorker,
  narrate,
  newWorld,
  observe,
  onStore,
  parkUrls,
  pauseGoal,
  printedWhile,
  release,
  removeTestDirectories,
  seed,
  splitKind,
  stillHeld,
  SUMMARY,
  TARGET,
  until,
  urlsPark,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

const refusalOf = (
  result: Awaited<ReturnType<typeof endIt>>,
): { reason: string; detail: string } | undefined =>
  result._tag === "Failure"
    ? (result.failure as unknown as { reason: string; detail: string })
    : undefined;

/* ── end_attempt ends the session (bug-forge C3 fix 1) ─────────────────────── */

/** The worker's end_attempt call and its result, as the harness narrates them. */
const narrateEnd = async (world: World, sessionId: string) => {
  // The narration subscribes as its run starts (as the wind-down tests wait for).
  await Bun.sleep(30);
  await narrate(world, sessionId, {
    _tag: "toolCall",
    callId: "call-end",
    tool: "mcp__bit__end_attempt",
    input: "{}",
  });
  await narrate(world, sessionId, {
    _tag: "toolResult",
    callId: "call-end",
    tool: undefined,
    output: "{}",
    failed: false,
  });
};

/**
 * A Claude Code sub-agent's card, as the worker's narration carries it: `calls` tool calls
 * so far, the newest `tool`. Its own tool calls and results never reach the narration as the
 * worker's — the review's M1 path.
 */
const narrateSubagent = (
  world: World,
  sessionId: string,
  calls: number,
  tool: string,
) =>
  narrate(world, sessionId, {
    _tag: "subagent",
    callId: "call-agent",
    tool: "Agent",
    agentType: "general-purpose",
    description: "End the attempt",
    task: "Call end_attempt with a negative verdict.",
    background: false,
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    calls,
    lines: [{ tool, input: "{}", result: null, failed: false }],
    activity: null,
    result: null,
    failure: null,
    stop: "with_turn",
  });

const onStoreAt = async <A, E>(
  root: string,
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
) => {
  const world = newWorld(root);
  try {
    return await onStore(world, use);
  } finally {
    await world.runtime.dispose();
  }
};

describe("end_attempt: the worker's own verdict (bug-forge C3, A12 W4)", () => {
  test("Positive over a positive observation completes the intent: no reminder, no summary, no next worker", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "positive");
      const ended = await endIt(world, started.attemptId, {
        verdict: "positive",
      });
      expect(ended._tag).toBe("Success");
      if (ended._tag === "Success") {
        expect(ended.success.verdict).toBe("positive");
        expect(ended.success.replayed).toBe(false);
        expect(ended.success.next).toContain("completes the intent");
      }
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_positive",
      );
      expect(done?.status).toBe("completed_positive");
      const rows = await attemptsOf(world, intentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.end_verdict).toBe("positive");
      expect(rows[0]?.end_summary).toBeNull();
      expect(rows[0]?.handoff_reason).toBe(
        "it ended the attempt Positive, which completed the intent",
      );
      // Only its opening: it ended itself, so nothing else was sent.
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        1,
      );
      expect(world.fake.ended).toContain(started.harnessSessionId);
      expect(await historyOf(world, intentId)).toContain(
        "Worker 1 ended its attempt: Positive, which completes the intent.",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Positive is refused without a positive observation of this attempt, and nothing is written", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "negative");
      const refused = refusalOf(
        await endIt(world, started.attemptId, { verdict: "positive" }),
      );
      expect(refused?.reason).toBe("invalid");
      expect(refused?.detail).toContain(
        "a positive verdict needs at least one positive observation recorded in this attempt",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.end_at).toBeNull();
      // The same operation id may now be used for a corrected call.
      const fixed = await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      expect(fixed._tag).toBe("Success");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a positive observation alone no longer completes the intent: the verdict counts", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "positive");
      expect(
        (
          await endIt(world, started.attemptId, {
            verdict: "inconclusive",
            handoffSummary: SUMMARY,
          })
        )._tag,
      ).toBe("Success");
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) =>
          intent?.status !== "claimed" && intent?.status !== undefined,
      );
      // Its last worker's verdict is the chain's outcome, not its positive observation.
      expect(done?.status).toBe("completed_inconclusive");
      const rows = await attemptsOf(world, intentId);
      expect(rows[0]?.handoff_state).toBe("stored");
      expect(rows[0]?.handoff_summary).toBe(SUMMARY);
      // read_attempt says how its worker ended it, and its result is the verdict.
      const wire = attemptWire(rows[0]!, 1, []);
      expect(wire.result).toBe("inconclusive");
      expect(wire.ended_by_worker).toMatchObject({
        verdict: "inconclusive",
        // Why it is inconclusive (findings loop F1): the reason its end named.
        inconclusive_reason: "out_of_time",
        reason: "Twelve routes refuse it; two do not.",
        handoff_summary: SUMMARY,
      });
      // The planner's briefing names the verdict and its reason under the completed intent,
      // and the typed reason follows "inconclusive" wherever a line says it (F1): the
      // intent's line, its Completed entry and its worker's end.
      const briefing = await onStore(world, (store) =>
        buildGoalBriefing("goal-1").pipe(
          Effect.provideService(ObservationStore, store),
        ),
      );
      expect(briefing.rendered).toContain(
        `${started.attemptId} ended by its worker: inconclusive (out of time) — Twelve routes refuse it; two do not.`,
      );
      // Its Completed entry is its one line (ST4b, ST3c review 2 RV2-N2).
      expect(briefing.rendered).not.toContain(
        `- [completed_inconclusive (out of time)] ${intentId}`,
      );
      expect(briefing.rendered).toContain(
        "It is listed under Completed intents or Closed by planner below.",
      );
      expect(briefing.rendered).toContain(
        "1. Completed · Inconclusive (out of time) — ",
      );
      expect(
        briefing.briefing.intents.find((each) => each.intentId === intentId)
          ?.inconclusiveReason,
      ).toBe("out_of_time");
      // The next round's "what changed" says it too.
      const changed = await onStore(world, (store) =>
        store.whatChangedSince("goal-1"),
      );
      expect(
        changed.intentsCompleted.map((each) => [
          each.intentId,
          each.status,
          each.inconclusiveReason,
        ]),
      ).toEqual([[intentId, "completed_inconclusive", "out_of_time"]]);
      expect(renderWhatChanged(whatChangedOf(changed, []))).toContain(
        `- ${intentId} · Completed · Inconclusive (out of time) — `,
      );
      // The browser's views carry it: on the intent, and on its attempt's end.
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intentsForGoal("goal-1"), (intents) =>
          intentViewsOf(store, intents),
        ),
      );
      const view = views.find((each) => each.intentId === intentId);
      expect(view?.inconclusiveReason).toBe("out_of_time");
      // And its history line says why the worker ended it Inconclusive.
      expect(view?.history.map((entry) => entry.text)).toContain(
        "Worker 1 ended its attempt: Inconclusive (out of time).",
      );
      expect(view?.attemptList[0]?.end?.inconclusiveReason).toBe("out_of_time");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Negative and Inconclusive need a summary and a reason; a verdict is needed outside a wind-down", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      for (const verdict of ["negative", "inconclusive"] as const) {
        const refused = refusalOf(
          await endIt(world, started.attemptId, { verdict }),
        );
        expect(refused?.reason).toBe("invalid");
        expect(refused?.detail).toContain("handoff_summary is missing");
      }
      expect(
        refusalOf(
          await endIt(world, started.attemptId, {
            verdict: "negative",
            reason: "  ",
            handoffSummary: SUMMARY,
          }),
        )?.detail,
      ).toContain("reason is empty");
      expect(
        refusalOf(
          await endIt(world, started.attemptId, {
            verdict: null,
            handoffSummary: SUMMARY,
          }),
        )?.detail,
      ).toContain("verdict is missing");
      // An Inconclusive verdict names its reason (findings loop F1); Negative carries none.
      const unnamed = refusalOf(
        await endIt(world, started.attemptId, {
          verdict: "inconclusive",
          inconclusiveReason: null,
          handoffSummary: SUMMARY,
        }),
      );
      expect(unnamed?.reason).toBe("invalid");
      expect(unnamed?.detail).toContain("inconclusive_reason is missing");
      expect(unnamed?.detail).toContain("rate_limited");
      expect(unnamed?.detail).toContain("your attempt has not ended");
      // Its summary is there, so the refusal is about the reason alone.
      expect(unnamed?.detail).not.toContain("handoff_summary");
      // With neither, one refusal names both: one call to fix them, not two.
      const neither = refusalOf(
        await endIt(world, started.attemptId, {
          verdict: "inconclusive",
          inconclusiveReason: null,
        }),
      );
      expect(neither?.reason).toBe("invalid");
      expect(neither?.detail).toContain("inconclusive_reason is missing");
      expect(neither?.detail).toContain(
        "handoff_summary is missing too — add it in that same call: an inconclusive verdict hands the intent on",
      );
      const misplaced = refusalOf(
        await endIt(world, started.attemptId, {
          verdict: "negative",
          inconclusiveReason: "rate_limited",
          handoffSummary: SUMMARY,
        }),
      );
      expect(misplaced?.reason).toBe("invalid");
      expect(misplaced?.detail).toContain(
        "inconclusive_reason was given with a negative verdict",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.end_at).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Negative hands on its summary: nothing is asked of it, and the next worker continues from it", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "negative");
      expect(
        (
          await endIt(world, started.attemptId, {
            verdict: "negative",
            handoffSummary: SUMMARY,
          })
        )._tag,
      ).toBe("Success");
      await release(world, started.harnessSessionId);
      const both = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      const [first, second] = both;
      // Neither a reminder nor bit's summary request: its own end carried the summary.
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        1,
      );
      expect(first?.handoff_state).toBe("stored");
      expect(first?.handoff_summary).toBe(SUMMARY);
      const handoff = await world.briefing(
        second!.id,
        second!.harness_session_id ?? "",
      );
      expect(handoff).toContain("ended negative");
      expect(handoff).toContain(SUMMARY);
      const events = await eventsOf(world, intentId);
      expect(
        events.find((event) => event.kind === "intent.handoff")?.payload,
      ).toMatchObject({ state: "stored", from: "end_attempt" });
      // The intent view shows the end on the attempt.
      const view = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      const attempt = view
        .find((intent) => intent.intentId === intentId)
        ?.attemptList.find((each) => each.attemptId === started.attemptId);
      expect(attempt?.end).toMatchObject({
        verdict: "negative",
        reason: "Twelve routes refuse it; two do not.",
        summary: SUMMARY,
      });
      expect(attempt?.result).toBe("negative");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a retry under its operation id is answered again; other input under it, or a second end, is refused", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const first = await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      expect(first._tag).toBe("Success");
      const again = await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      expect(again._tag === "Success" && again.success.replayed).toBe(true);
      expect(
        again._tag === "Success" &&
          first._tag === "Success" &&
          again.success.endedAt === first.success.endedAt,
      ).toBe(true);
      const changed = refusalOf(
        await endIt(world, started.attemptId, {
          verdict: "negative",
          handoffSummary: SUMMARY,
        }),
      );
      expect(changed?.reason).toBe("conflict");
      expect(changed?.detail).toContain("already used with different input");
      const second = refusalOf(
        await endIt(world, started.attemptId, {
          operationId: "end-other",
          verdict: "negative",
          handoffSummary: SUMMARY,
        }),
      );
      expect(second?.reason).toBe("conflict");
      expect(second?.detail).toContain("already ended with end_attempt");
      // Its writes ended with it.
      const write = await Effect.runPromise(
        Effect.result(
          Effect.promise(() => observe(world, started.attemptId, "negative")),
        ),
      ).catch((error: unknown) => error);
      expect(String(write)).toContain("ended with end_attempt");
      // Settled, a retry is still answered: nothing new is written.
      await release(world, started.harnessSessionId);
      await until(
        () => attemptsOf(world, intentId),
        (rows) => rows[0]?.status !== "running",
      );
      const late = await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      expect(late._tag === "Success" && late.success.replayed).toBe(true);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker that ends its turn without it is reminded once; one that answers the reminder with it is asked nothing more", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "inconclusive");
      world.fake.knobs.onPrompt = async (text) => {
        if (!text.includes('kind="end-attempt-reminder"')) return;
        await endIt(world, started.attemptId, {
          verdict: "inconclusive",
          handoffSummary: SUMMARY,
        });
      };
      await release(world, started.harnessSessionId);
      const both = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      expect(prompts.map((prompt) => splitKind(prompt.text))).toEqual([
        "worker-attempt",
        "end-attempt-reminder",
      ]);
      expect(both[0]?.handoff_summary).toBe(SUMMARY);
    } finally {
      world.fake.knobs.onPrompt = undefined;
      await world.runtime.dispose();
    }
  });

  test("in a wind-down, an end without a verdict is Paused with its reason and summary; the resume starts from it", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      expect((await askWindDown(world, started.attemptId))._tag).toBe(
        "delivered",
      );
      const request = world.fake
        .session(started.harnessSessionId)
        .prompts.at(-1)?.text;
      expect(request).toContain("End your attempt with end_attempt");
      expect(request).toContain("Give a verdict only if your evidence settles");
      // An end without a verdict carries no inconclusive reason (findings loop F1): given
      // one, it is refused with what to remove, and the attempt has not ended.
      const withReason = refusalOf(
        await endIt(world, started.attemptId, {
          verdict: null,
          inconclusiveReason: "out_of_time",
          handoffSummary: SUMMARY,
        }),
      );
      expect(withReason?.reason).toBe("invalid");
      expect(withReason?.detail).toContain(
        "inconclusive_reason was given with no verdict",
      );
      expect(withReason?.detail).toContain("Remove inconclusive_reason");
      expect(
        (await attemptsOf(world, intentId)).find(
          (row) => row.id === started.attemptId,
        )?.end_at,
      ).toBeNull();
      const ended = await endIt(world, started.attemptId, {
        verdict: null,
        handoffSummary: SUMMARY,
      });
      expect(ended._tag === "Success" && ended.success.verdict).toBeNull();
      // The goal's wind-down: the answer and the history line say so (and a wind-down
      // for the attempt's own compactions says otherwise — PC fix 1, PC-4).
      expect(ended._tag === "Success" ? ended.success.next : "").toContain(
        "without a verdict while the goal winds down: it ends Paused",
      );
      expect(await historyOf(world, intentId)).toContain(
        "Worker 1 ended its attempt without a verdict while the goal wound down, with a handoff summary.",
      );
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const rows = await attemptsOf(world, intentId);
      expect(rows).toHaveLength(1);
      // Paused: settled interrupted by the wind-down, not Inconclusive.
      expect(rows[0]?.status).toBe("interrupted");
      expect(rows[0]?.end_verdict).toBeNull();
      expect(rows[0]?.handoff_summary).toBe(SUMMARY);
      expect(
        await onStore(world, (store) => store.pauseHeld(intentId)),
      ).toEqual({
        resumeFrom: started.attemptId,
        workerIndex: 0,
        woundDown: true,
      });
    } finally {
      await world.runtime.dispose();
    }
  });

  test("in a wind-down, a verdict settles the worker's turn: the chain is held at the next worker, or the last worker's verdict is the outcome", async () => {
    for (const extra of [1, 0]) {
      const world = newWorld();
      try {
        const intentId = await seed(world, extra);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        await observe(world, started.attemptId, "negative");
        await pauseGoal(world);
        await askWindDown(world, started.attemptId);
        expect(
          (
            await endIt(world, started.attemptId, {
              verdict: "negative",
              handoffSummary: SUMMARY,
            })
          )._tag,
        ).toBe("Success");
        await release(world, started.harnessSessionId);
        const intent = await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
        if (extra === 1) {
          expect(intent?.status).toBe("open");
          const held = await onStore(world, (store) =>
            store.pauseHeld(intentId),
          );
          // The next worker resumes it, with no pick of the ended attempt's.
          expect(held).toEqual({
            resumeFrom: started.attemptId,
            workerIndex: 1,
            woundDown: false,
          });
        } else {
          expect(intent?.status).toBe("completed_negative");
        }
        const rows = await attemptsOf(world, intentId);
        expect(rows[0]?.handoff_summary).toBe(SUMMARY);
      } finally {
        await world.runtime.dispose();
      }
    }
  });

  test("an attempt cut off after its end was recorded is settled once, with its verdict, and its chain goes on from the summary (a crash mid-call; fix 1, L1)", async () => {
    const root = mkdtempSync(join(tmpdir(), "bit-chain-"));
    directories.push(root);
    const world = newWorld(root);
    let attemptId = "";
    let intentId = "";
    try {
      intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      attemptId = started.attemptId;
      expect(
        (
          await endIt(world, attemptId, {
            verdict: "inconclusive",
            handoffSummary: SUMMARY,
          })
        )._tag,
      ).toBe("Success");
    } finally {
      // The server stops while the call's turn is still running.
      await world.runtime.dispose();
    }
    const cut = await onStoreAt(root, (store) =>
      store.loadAttempt(attemptId, TARGET),
    );
    expect(cut?.status).not.toBe("running");
    const next = newWorld(root);
    try {
      await next.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.resumeChains([
            {
              targetId: TARGET,
              workspace: next.workspace,
              title: "bit: shop",
            },
          ]),
        ),
      );
      const after = await onStore(next, (store) =>
        store.loadAttempt(attemptId, TARGET),
      );
      // Settled once, and as its worker ended it: the restart's chain step does not
      // settle it again, nor read it as uncertain.
      expect(cut?.status).toBe("succeeded");
      expect(after?.status).toBe(cut?.status);
      expect(after?.ended_at).toBe(cut?.ended_at ?? null);
      expect(after?.end_verdict).toBe("inconclusive");
      expect(after?.handoff_summary).toBe(SUMMARY);
      // Its chain went on to the next worker, from its summary: not paused.
      const rows = await until(
        () => attemptsOf(next, intentId),
        (each) => each.length === 2,
      );
      expect(rows[1]?.chain_index).toBe(1);
      const events = await eventsOf(next, intentId);
      expect(events.some((event) => event.kind === "intent.chain.paused")).toBe(
        false,
      );
    } finally {
      await next.runtime.dispose();
    }
  });
});

describe("end_attempt ends the worker's session (bug-forge C3 fix 1, M1)", () => {
  test("a worker that keeps going after its end is cut off after the grace: it settles with its verdict, gives its place back, and the next worker starts", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await observe(world, started.attemptId, "negative");
      const ended = await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      expect(ended._tag).toBe("Success");
      const at = Date.now();
      await narrateEnd(world, started.harnessSessionId);
      // The worker never ends its turn by itself: bit does, after the grace.
      const both = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      expect(fake.interrupts).toHaveLength(1);
      const after = (fake.interrupts[0] ?? 0) - at;
      expect(after).toBeGreaterThanOrEqual(250);
      expect(after).toBeLessThan(2_000);
      // Settled with its verdict — not interrupted, not uncertain — and handed on.
      expect(both[0]?.status).toBe("succeeded");
      expect(both[0]?.end_verdict).toBe("negative");
      expect(both[0]?.handoff_summary).toBe(SUMMARY);
      expect(both[0]?.stopped_at).toBeNull();
      expect(both[1]?.chain_index).toBe(1);
      // Its session is ended and its place under "Run at most" given back.
      expect(world.fake.ended).toContain(started.harnessSessionId);
      expect(await stillHeld(world, started.attemptId)).toBe(false);
      // Only its opening went in: no reminder, no summary request.
      expect(fake.prompts).toHaveLength(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a tool call after its end ends the turn at once, without waiting out the grace", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await narrateEnd(world, started.harnessSessionId);
      await Bun.sleep(100);
      // Still within its grace: nothing is cut yet.
      expect(fake.interrupts).toHaveLength(0);
      const at = Date.now();
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "call-after",
        tool: "Bash",
        input: JSON.stringify({ command: "curl http://lab/api/orders/1" }),
      });
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_inconclusive",
      );
      expect(done?.status).toBe("completed_inconclusive");
      // The first is bit's cut; reaching the outcome then ends the session by id as well.
      expect(fake.interrupts.length).toBeGreaterThanOrEqual(1);
      expect((fake.interrupts[0] ?? 0) - at).toBeLessThan(1_000);
      const rows = await attemptsOf(world, intentId);
      expect(rows[0]?.status).toBe("succeeded");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a turn that does not end on bit's Stop is stopped as a Stop stops it, and still settles with its verdict", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // interruptEndsTurn stays off: the harness takes the interrupt and the turn runs on.
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      await narrateEnd(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
      expect(done?.status).toBe("completed_negative");
      const rows = await attemptsOf(world, intentId);
      expect(rows[0]?.status).toBe("succeeded");
      expect(rows[0]?.stopped_at).toBeNull();
      expect(await stillHeld(world, started.attemptId)).toBe(false);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("once it has ended, the operator's, the goal agent's and the planner's messages are refused and a wind-down asks nothing — even before its result is narrated", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      const fake = world.fake.session(started.harnessSessionId);
      const before = fake.prompts.length;
      const operator = await messageWorker(
        world,
        started.attemptId,
        "Also try /b.",
      );
      expect(operator._tag === "Failure" && operator.failure.reason).toBe(
        "finishing",
      );
      expect(operator._tag === "Failure" && operator.failure.detail).toContain(
        "this attempt has ended",
      );
      const goalChat = await world.run(
        Effect.result(
          Effect.flatMap(RunSupervisor, (s) =>
            s.goalMessage({
              targetId: TARGET,
              goalId: "goal-1",
              goalSessionId: "gas_one",
              attemptId: started.attemptId,
              message: "Also read the export route.",
              why: "the operator asked",
              actionId: null,
              callerScope: `${TARGET}/goal/goal-1/gas_one`,
              operationId: "op-msg-end",
              messageId: "m-op-msg-end",
            }),
          ),
        ),
      );
      expect(goalChat._tag === "Failure" && goalChat.failure.detail).toContain(
        "ended by its worker with end_attempt",
      );
      const planner = await world.run(
        Effect.result(
          Effect.flatMap(RunSupervisor, (s) =>
            s.steer({
              targetId: TARGET,
              goalId: "goal-1",
              roundId: "round-1",
              attemptId: started.attemptId,
              message: "Stay on /api/v2.",
              callerScope: `${TARGET}/round/round-1`,
              operationId: "op-steer-end",
              messageId: "msg-steer-end",
            }),
          ),
        ),
      );
      expect(planner._tag === "Failure" && planner.failure.detail).toContain(
        "ended by its worker with end_attempt",
      );
      await pauseGoal(world);
      expect((await askWindDown(world, started.attemptId))._tag).toBe(
        "finishing",
      );
      // Nothing went in after its opening.
      expect(fake.prompts.length).toBe(before);
      // Its turn ends; it settles with its own verdict, not as a wind-down.
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (each) => each[0]?.status !== "running",
      );
      expect(rows[0]?.status).toBe("succeeded");
      expect(rows[0]?.wind_down_at).toBeNull();
      expect(rows[0]?.wind_down_end).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the operator's Stop after its end ends the session now, is not recorded as a stop, and its chain goes on", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await narrateEnd(world, started.harnessSessionId);
      const stopped = await world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.stop(started.attemptId, "Enough."),
        ),
      );
      expect(stopped.status).toBe("succeeded");
      const rows = await until(
        () => attemptsOf(world, intentId),
        (each) => each.length === 2,
      );
      expect(rows[0]?.stopped_at).toBeNull();
      expect(rows[0]?.stop_reason).toBeNull();
      expect(rows[0]?.handoff_summary).toBe(SUMMARY);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("bit sees every end_attempt, not only the ones in the worker's own stream (bug-forge C3 fix 2, M1)", () => {
  test("an end a sub-agent made — never narrated as the worker's — is cut after the grace from its write: it settles with its verdict and the next worker starts", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await Bun.sleep(30);
      // The worker's Agent call, then the sub-agent's own end_attempt: only its card moves.
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "call-agent",
        tool: "Agent",
        input: "{}",
      });
      await narrateSubagent(
        world,
        started.harnessSessionId,
        1,
        "mcp__bit__end_attempt",
      );
      const ended = await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      expect(ended._tag).toBe("Success");
      const at = Date.now();
      await announceEnd(world, started.attemptId);
      const both = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      expect(fake.interrupts).toHaveLength(1);
      const after = (fake.interrupts[0] ?? 0) - at;
      expect(after).toBeGreaterThanOrEqual(250);
      expect(after).toBeLessThan(2_000);
      expect(both[0]?.status).toBe("succeeded");
      expect(both[0]?.end_verdict).toBe("negative");
      expect(both[0]?.handoff_summary).toBe(SUMMARY);
      expect(both[0]?.stopped_at).toBeNull();
      expect(await stillHeld(world, started.attemptId)).toBe(false);
      expect(fake.prompts).toHaveLength(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("after a sub-agent's end, the worker's next tool call — or the sub-agent's — ends the turn at once", async () => {
    for (const next of ["worker", "subagent"] as const) {
      const world = newWorld(undefined, undefined, "30 seconds");
      try {
        const intentId = await seed(world, 0);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        const fake = world.fake.session(started.harnessSessionId);
        fake.interruptEndsTurn = true;
        await Bun.sleep(30);
        await narrateSubagent(
          world,
          started.harnessSessionId,
          1,
          "mcp__bit__end_attempt",
        );
        await endIt(world, started.attemptId, {
          verdict: "inconclusive",
          handoffSummary: SUMMARY,
        });
        await announceEnd(world, started.attemptId);
        await Bun.sleep(100);
        expect(fake.interrupts).toHaveLength(0);
        const at = Date.now();
        if (next === "worker")
          await narrate(world, started.harnessSessionId, {
            _tag: "toolCall",
            callId: "call-after",
            tool: "Bash",
            input: JSON.stringify({ command: "curl http://lab/carry-1" }),
          });
        else await narrateSubagent(world, started.harnessSessionId, 2, "Bash");
        const done = await until(
          () => intentOf(world, intentId),
          (intent) => intent?.status === "completed_inconclusive",
        );
        expect(done?.status).toBe("completed_inconclusive");
        expect((fake.interrupts[0] ?? 0) - at).toBeLessThan(1_000);
        expect((await attemptsOf(world, intentId))[0]?.status).toBe(
          "succeeded",
        );
      } finally {
        await world.runtime.dispose();
      }
    }
  });

  test("an end whose announcement and narrated result are both lost is found by the row on the worker's next tool call, which ends the turn at once", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await Bun.sleep(30);
      // The end is written; neither its announcement nor its result reaches bit.
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      await Bun.sleep(100);
      expect(fake.interrupts).toHaveLength(0);
      const at = Date.now();
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "call-after",
        tool: "Bash",
        input: JSON.stringify({ command: "curl http://lab/carry-1" }),
      });
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
      expect(done?.status).toBe("completed_negative");
      expect((fake.interrupts[0] ?? 0) - at).toBeLessThan(1_000);
      const rows = await attemptsOf(world, intentId);
      expect(rows[0]?.status).toBe("succeeded");
      expect(rows[0]?.stopped_at).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the end_attempt call itself does not cut the turn, even when its row is already written by the time bit reads it", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await Bun.sleep(30);
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      // Its call narrated late, after the write: still the end itself, not a call after it.
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "call-end",
        tool: "mcp__bit__end_attempt",
        input: "{}",
      });
      await Bun.sleep(150);
      expect(fake.interrupts).toHaveLength(0);
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
      expect(done?.status).toBe("completed_negative");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a tool call the harness reported before the end, read only after it, is not a call after the end: the grace still runs", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await Bun.sleep(30);
      const before = Date.now() - 5_000;
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      // Received five seconds before the end was written, narrated late.
      await Effect.runPromise(
        PubSub.publish(fake.events, {
          type: "test",
          sequence: undefined,
          at: before,
          outcome: undefined,
          detail: {
            _tag: "toolCall",
            callId: "call-before",
            tool: "Bash",
            input: JSON.stringify({ command: "curl http://lab/before" }),
          },
        }),
      );
      await Bun.sleep(200);
      expect(fake.interrupts).toHaveLength(0);
      // Its row read did mark the end, though: a message is refused now.
      const sent = await messageWorker(world, started.attemptId, "Also /b.");
      expect(sent._tag === "Failure" && sent.failure.reason).toBe("finishing");
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an end announced and narrated at once is seen once: one grace, one cut", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      const at = Date.now();
      let both: Awaited<ReturnType<typeof attemptsOf>> = [];
      const printed = await printedWhile(async () => {
        await Promise.all([
          announceEnd(world, started.attemptId),
          narrateEnd(world, started.harnessSessionId),
          announceEnd(world, started.attemptId),
        ]);
        both = await until(
          () => attemptsOf(world, intentId),
          (rows) => rows.length === 2,
        );
        await Bun.sleep(400);
      });
      // Noticed once — one grace — whichever path saw it first.
      expect(
        printed.split(
          "a worker ended its attempt with end_attempt; bit ends its turn after a short grace",
        ).length - 1,
      ).toBe(1);
      expect(fake.interrupts).toHaveLength(1);
      const after = (fake.interrupts[0] ?? 0) - at;
      expect(after).toBeGreaterThanOrEqual(250);
      expect(after).toBeLessThan(2_000);
      expect(both[0]?.status).toBe("succeeded");
      expect(both[0]?.end_verdict).toBe("negative");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an announcement for an attempt of another target, or one not running here, changes nothing", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await announceEnd(world, started.attemptId, "another-target");
      await announceEnd(world, "att_not_here");
      // Not ended: the row says so, and an announcement alone does not.
      await announceEnd(world, started.attemptId);
      await Bun.sleep(500);
      expect(fake.interrupts).toHaveLength(0);
      expect(await stillHeld(world, started.attemptId)).toBe(true);
      const sent = await messageWorker(world, started.attemptId, "Also /b.");
      expect(sent._tag).toBe("Success");
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("end_attempt's rules, pinned (bug-forge C3 fix 2, L2)", () => {
  test("a planner's stop after the end is refused, sending and recording nothing (R2-01)", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      const fake = world.fake.session(started.harnessSessionId);
      const before = fake.prompts.length;
      const stopped = await world.run(
        Effect.result(
          Effect.flatMap(RunSupervisor, (s) =>
            s.plannerStop({
              targetId: TARGET,
              goalId: "goal-1",
              roundId: "round-1",
              attemptId: started.attemptId,
              reason: "Looping",
              message: "Stop: you are looping on /api/v2.",
              callerScope: `${TARGET}/round/round-1`,
              operationId: "op-stop-end",
              messageId: "msg-stop-end",
            }),
          ),
        ),
      );
      expect(stopped._tag).toBe("Failure");
      expect(stopped._tag === "Failure" && stopped.failure.reason).toBe(
        "not_running",
      );
      expect(fake.prompts.length).toBe(before);
      expect(fake.interrupts).toHaveLength(0);
      await release(world, started.harnessSessionId);
      const rows = await until(
        () => attemptsOf(world, intentId),
        (each) => each.length === 2,
      );
      expect(rows[0]?.status).toBe("succeeded");
      expect(rows[0]?.stopped_at).toBeNull();
      expect(rows[0]?.stop_reason).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the operator's Stop after the end, while the run is in its chain step, waits for that step: the next worker still starts (R2-05)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      // The chain step parks just before it claims for Worker 2.
      const park = parkUrls(1);
      await release(world, started.harnessSessionId);
      await Effect.runPromise(Deferred.await(urlsPark.parked));
      let answered = false;
      const stopping = world
        .run(
          Effect.flatMap(RunSupervisor, (s) =>
            s.stop(started.attemptId, "Enough."),
          ),
        )
        .finally(() => {
          answered = true;
        });
      await Bun.sleep(200);
      // Not interrupted: the Stop waits for the chain step it found.
      expect(answered).toBe(false);
      await Effect.runPromise(Deferred.succeed(park, undefined));
      const stopped = await stopping;
      expect(stopped.status).toBe("succeeded");
      const rows = await until(
        () => attemptsOf(world, intentId),
        (each) => each.length === 2,
      );
      expect(rows[0]?.stopped_at).toBeNull();
      expect(rows[0]?.handoff_summary).toBe(SUMMARY);
      expect(rows[1]?.chain_index).toBe(1);
      expect((await intentOf(world, intentId))?.claimedByAttemptId).toBe(
        rows[1]?.id,
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a message taken before the end opens no turn after it: the run settles when the turn that ended it ends (R2-06)", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      await Bun.sleep(30);
      const sent = await messageWorker(world, started.attemptId, "Also /b.");
      expect(sent._tag).toBe("Success");
      await endIt(world, started.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      await announceEnd(world, started.attemptId);
      await Bun.sleep(50);
      const waitsBefore = fake.waits;
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_negative",
      );
      expect(done?.status).toBe("completed_negative");
      // The message's turn was the one that ended: nothing more was waited for.
      expect(fake.waits).toBe(waitsBefore);
      expect((await attemptsOf(world, intentId))[0]?.status).toBe("succeeded");
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("end_attempt's rules, pinned (bug-forge C3 fix 1, L2)", () => {
  test("a positive observation of another attempt of the same intent does not allow Positive (R02)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const first = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, first.attemptId, "positive");
      // Worker 1 ends Negative despite its positive observation: the chain goes on.
      await endIt(world, first.attemptId, {
        verdict: "negative",
        handoffSummary: SUMMARY,
      });
      await release(world, first.harnessSessionId);
      const both = await until(
        () => attemptsOf(world, intentId),
        (rows) => rows.length === 2,
      );
      const second = both[1]!;
      const refused = refusalOf(
        await endIt(world, second.id, { verdict: "positive" }),
      );
      expect(refused?.reason).toBe("invalid");
      expect(refused?.detail).toContain(
        "needs at least one positive observation recorded in this attempt",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a Positive verdict stores no handoff summary, even when one is given (R06)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "positive");
      expect(
        (
          await endIt(world, started.attemptId, {
            verdict: "positive",
            handoffSummary: SUMMARY,
          })
        )._tag,
      ).toBe("Success");
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.end_verdict).toBe("positive");
      expect(row?.end_summary).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an operator message is refused as finishing while the run is past its turn, taking its handoff summary (R08)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      // No end_attempt: the reminder goes in, then bit asks for a summary, which hangs.
      fake.summaryHangs = true;
      await release(world, started.harnessSessionId);
      await until(
        async () => fake.prompts,
        (prompts) =>
          prompts.some((prompt) =>
            prompt.text.includes('kind="handoff-summary-request"'),
          ),
      );
      const before = fake.prompts.length;
      const refused = await messageWorker(world, started.attemptId, "Try /b.");
      expect(refused._tag === "Failure" && refused.failure.reason).toBe(
        "finishing",
      );
      expect(refused._tag === "Failure" && refused.failure.detail).toContain(
        "is ending",
      );
      expect(fake.prompts.length).toBe(before);
    } finally {
      await world.runtime.dispose();
    }
  });
});

/* ── C3 review 3 carry-overs (bug-forge C4) ─────────────────────────────────── */

describe("C3 review 3 carry-overs, pinned (bug-forge C4)", () => {
  const WORDS = "C4-OPERATOR-WORDS: try PATCH /memo first.";
  test("a Stop inside the end's grace: the grace that wakes after the run ended asks the harness nothing (L1)", async () => {
    const world = newWorld(undefined, undefined, "400 millis");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      await Bun.sleep(30);
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await announceEnd(world, started.attemptId);
      await Bun.sleep(30);
      expect(fake.interrupts).toHaveLength(0);
      const stopped = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.stop(started.attemptId)),
      );
      expect(stopped.status).toBe("succeeded");
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_inconclusive",
      );
      await until(
        () => stillHeld(world, started.attemptId),
        (still) => !still,
      );
      // The run is over well inside the grace: what it asked of the harness is all it asks.
      const afterRun = fake.interrupts.length;
      expect(afterRun).toBeGreaterThan(0);
      await Bun.sleep(900);
      expect(fake.interrupts).toHaveLength(afterRun);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a taken operator message leaves the hold once its window has passed, though the transcript never names it (R3-03, R3-04, N2)", async () => {
    const world = newWorld();
    const held = (attemptId: string) =>
      world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.untakenMessages({
            targetId: TARGET,
            attemptId,
            written: new Set(),
          }),
        ),
      );
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      expect((await messageWorker(world, started.attemptId, WORDS))._tag).toBe(
        "Success",
      );
      const [one] = await held(started.attemptId);
      await narrate(world, started.harnessSessionId, {
        _tag: "taken",
        messageIds: [one?.messageId ?? ""],
      });
      await Bun.sleep(30);
      // Inside the window: still shown, as the transcript may not have it yet.
      expect((await held(started.attemptId)).length).toBe(1);
      await Bun.sleep(450);
      // Past it: gone, though no transcript ever named its id.
      expect(await held(started.attemptId)).toEqual([]);
      // One never taken stays, however long it waits.
      expect(
        (await messageWorker(world, started.attemptId, `${WORDS} (2)`))._tag,
      ).toBe("Success");
      await Bun.sleep(450);
      expect((await held(started.attemptId)).length).toBe(1);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("live, Claude Code's interrupt marker after bit's own cut reads as bit ending the turn; one from a Stop before any end does not (N3)", async () => {
    const world = newWorld(undefined, undefined, "200 millis");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const markers = world.runtime.runPromise(
        Effect.flatMap(RunNarrations, (narrations) =>
          Stream.runCollect(
            Stream.take(
              Stream.filter(
                narrations.subscribe({ attemptId: started.attemptId }),
                (item) => item.entry.detail._tag === "marker",
              ),
              2,
            ),
          ),
        ),
      );
      await Bun.sleep(30);
      const stopped = {
        _tag: "marker" as const,
        marker: "interrupted",
        text: "[Request interrupted by user for tool use]",
      };
      // Before any end: the harness's own words.
      await narrate(world, started.harnessSessionId, stopped);
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await announceEnd(world, started.attemptId);
      const fake = world.fake.session(started.harnessSessionId);
      await until(
        async () => fake.interrupts.length,
        (count) => count > 0,
      );
      // After bit's cut: bit's.
      await narrate(world, started.harnessSessionId, stopped);
      const seen = [...(await markers)].map((item) =>
        item.entry.detail._tag === "marker" ? item.entry.detail.text : "",
      );
      expect(seen).toEqual([stopped.text, BIT_ENDED_TURN_TEXT]);
      await release(world, started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("after an end, a sub-agent's card refreshed with no new tool call does not cut the turn before the grace (R3-05)", async () => {
    const world = newWorld(undefined, undefined, "30 seconds");
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const fake = world.fake.session(started.harnessSessionId);
      fake.interruptEndsTurn = true;
      await Bun.sleep(30);
      // The sub-agent's one call so far, a Bash it ran before the end.
      await narrateSubagent(world, started.harnessSessionId, 1, "Bash");
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await announceEnd(world, started.attemptId);
      await Bun.sleep(100);
      // The same card again — its closing words, no call — is not a tool call.
      await narrateSubagent(world, started.harnessSessionId, 1, "Bash");
      await Bun.sleep(300);
      expect(fake.interrupts).toHaveLength(0);
      // A real call after it still cuts at once.
      await narrateSubagent(world, started.harnessSessionId, 2, "Bash");
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "completed_inconclusive",
      );
      expect(fake.interrupts.length).toBeGreaterThan(0);
    } finally {
      await world.runtime.dispose();
    }
  });
});
