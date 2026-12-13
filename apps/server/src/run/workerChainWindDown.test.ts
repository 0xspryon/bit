/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): the wind-down of a running worker and of
 * a goal, and a wind-down cut off or refused.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect } from "effect";
import { intentViewsOf } from "../http/intentViews";
import { attemptWire } from "../mcp/attemptReads";
import { GoalWindDowns } from "../plan/goalWindDown";
import { RunSupervisor } from "./supervisor";
import {
  askWindDown,
  attemptsOf,
  directories,
  eventsOf,
  historyOf,
  HOST,
  inHandoff,
  input,
  intentOf,
  narrate,
  newWorld,
  observe,
  onStore,
  pauseGoal,
  release,
  removeTestDirectories,
  seed,
  TARGET,
  until,
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

describe("the wind-down of a running worker (slice 6d)", () => {
  test("the request goes in as a preemptive steer and is recorded; its answer is the handoff; the intent goes back to open in its place, the chain not advanced, the session ended", async () => {
    const world = newWorld();
    try {
      // Two workers: a finished worker 1 would hand over to worker 2. A wound-down one does not.
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await observe(world, started.attemptId, "negative");
      await pauseGoal(world);
      const asked = await askWindDown(world, started.attemptId);
      expect(asked._tag).toBe("delivered");
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      const request = prompts.at(-1);
      expect(request?.text).toContain('kind="wind-down-request"');
      expect(request?.text).toContain("The operator paused this goal");
      expect(request?.text).toContain("handoff summary");
      expect(request?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      // Asking twice sends nothing more and keeps the first clock.
      const again = await askWindDown(world, started.attemptId);
      expect(again).toEqual(asked);
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        prompts.length,
      );
      const recorded = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(recorded?.wind_down_why).toBe("paused");
      expect(recorded?.wind_down_message).toBe(request?.text ?? null);

      // The worker answers and its turn ends.
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(done?.completedAt).toBeNull();
      const rows = await attemptsOf(world, intentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("interrupted");
      expect(rows[0]?.handoff_state).toBe("stored");
      expect(rows[0]?.handoff_summary).toBe(
        `Wound down ${started.harnessSessionId}: recorded obs-1; next, try GET /b.`,
      );
      // No summary request on top of the wind-down: its answer is the summary.
      expect(
        world.fake
          .session(started.harnessSessionId)
          .prompts.some((prompt) =>
            prompt.text.includes('kind="handoff-summary-request"'),
          ),
      ).toBe(false);
      const events = await eventsOf(world, intentId);
      const held = events.find(
        (event) => event.kind === "intent.chain.wound_down",
      );
      expect(held?.payload).toMatchObject({
        resumeFrom: started.attemptId,
        workerIndex: 0,
        woundDown: true,
        forceStopped: false,
      });
      expect(events.map((event) => event.kind)).not.toContain(
        "intent.completed",
      );
      expect(world.fake.ended).toContain(started.harnessSessionId);
      // The intent is the loop's to resume, from the wound-down attempt.
      const resume = await onStore(world, (store) => store.pauseHeld(intentId));
      expect(resume).toEqual({
        resumeFrom: started.attemptId,
        workerIndex: 0,
        woundDown: true,
      });
      expect(await historyOf(world, intentId)).toContain(
        "Its worker wound down (the goal was paused). It is open again and keeps its place: when the goal resumes, Worker 1 starts a new attempt from it.",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker that ignores it is force-stopped: the tool call in flight is recorded as an uncertain outcome, the summary as missing", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      world.fake.session(started.harnessSessionId).windDownSilent = true;
      await Bun.sleep(30);
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "c-done",
        tool: "Bash",
        input: JSON.stringify({ command: "curl /fast" }),
      });
      await narrate(world, started.harnessSessionId, {
        _tag: "toolResult",
        callId: "c-done",
        tool: "Bash",
        output: "200",
        failed: false,
      });
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "c-slow",
        tool: "Bash",
        input: JSON.stringify({ command: "curl /slow" }),
      });
      await Bun.sleep(30);
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.forceStop(started.attemptId),
        ),
      );
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(done?.completedAt).toBeNull();
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.status).toBe("interrupted");
      expect(row?.force_stopped_at).not.toBeNull();
      expect(row?.uncertain_call).toContain("curl /slow");
      expect(row?.uncertain_call).not.toContain("curl /fast");
      // Not the operator's stop.
      expect(row?.stopped_at).toBeNull();
      expect(row?.handoff_state).toBe("missing");
      expect(row?.handoff_reason).toBe(
        "it was force-stopped before it answered the wind-down request",
      );
      const events = await eventsOf(world, intentId);
      expect(
        events.find((event) => event.kind === "intent.chain.wound_down")
          ?.payload,
      ).toMatchObject({ forceStopped: true, woundDown: true });
      expect(world.fake.ended).toContain(started.harnessSessionId);
      // The view the intent page reads: the message it got, the force-stop, the call.
      const views = await onStore(world, (store) =>
        Effect.flatMap(store.intent(intentId), (intent) =>
          intentViewsOf(store, intent === undefined ? [] : [intent]),
        ),
      );
      const wind = views[0]?.attemptList[0]?.windDown;
      expect(wind?.why).toBe("paused");
      expect(wind?.message).toContain('kind="wind-down-request"');
      expect(wind?.forceStoppedAt).not.toBeNull();
      expect(wind?.uncertainCall).toContain("curl /slow");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a force-stop with no call in flight records none: a call that returned is not uncertain", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      world.fake.session(started.harnessSessionId).windDownSilent = true;
      await Bun.sleep(30);
      await narrate(world, started.harnessSessionId, {
        _tag: "toolCall",
        callId: "c-1",
        tool: "Bash",
        input: JSON.stringify({ command: "curl /done" }),
      });
      await narrate(world, started.harnessSessionId, {
        _tag: "toolResult",
        callId: "c-1",
        tool: "Bash",
        output: "200",
        failed: false,
      });
      await Bun.sleep(30);
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.forceStop(started.attemptId),
        ),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.force_stopped_at).not.toBeNull();
      expect(row?.uncertain_call).toBeNull();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a positive result recorded during the wind-down completes the intent, as always", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await observe(world, started.attemptId, "positive");
      await release(world, started.harnessSessionId);
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      expect(done?.status).toBe("completed_positive");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a worker whose turn ended before it was asked runs its chain step as usual: its summary is taken, and its next worker waits for Resume", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      world.fake.session(started.harnessSessionId).summaryHangs = true;
      await observe(world, started.attemptId, "negative");
      await release(world, started.harnessSessionId);
      await inHandoff(world, started.attemptId);
      await pauseGoal(world);
      expect((await askWindDown(world, started.attemptId))._tag).toBe(
        "finishing",
      );
      // The summary times out (two seconds here); the next worker is held by the pause.
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(done?.completedAt).toBeNull();
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      // Its own result counts: it finished, and was never asked.
      expect(row?.wind_down_at).toBeNull();
      expect(row?.status).toBe("succeeded");
      expect(
        await onStore(world, (store) => store.pauseHeld(intentId)),
      ).toEqual({
        resumeFrom: started.attemptId,
        workerIndex: 1,
        woundDown: false,
      });
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a start still starting is stopped, and its intent stays the loop's to start again", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const park = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkCreate = park;
      const starting = world.runtime.runPromise(
        Effect.result(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        ),
      );
      await Effect.runPromise(Deferred.await(world.fake.knobs.createParked));
      const attemptId = (await attemptsOf(world, intentId))[0]?.id ?? "";
      await pauseGoal(world);
      expect((await askWindDown(world, attemptId))._tag).toBe("stopping");
      const answer = await starting;
      await Effect.runPromise(Deferred.succeed(park, undefined));
      expect(answer._tag).toBe("Failure");
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(done?.status).toBe("open");
      const row = await onStore(world, (store) =>
        store.loadAttempt(attemptId, TARGET),
      );
      expect(row?.start_refusal).toContain("because the goal was paused");
      expect(row?.stopped_at).toBeNull();
      // Resumed, it is dispatchable again: not left to the operator.
      await pauseGoal(world, false);
      const dispatchable = await onStore(world, (store) =>
        store.dispatchableIntents("goal-1"),
      );
      expect(dispatchable.map((each) => each.intentId)).toEqual([intentId]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a start force-stopped under End says the goal was ended, not paused (bug-forge B fix 1, review 1 N3)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const park = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkCreate = park;
      const starting = world.runtime.runPromise(
        Effect.result(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        ),
      );
      await Effect.runPromise(Deferred.await(world.fake.knobs.createParked));
      const attemptId = (await attemptsOf(world, intentId))[0]?.id ?? "";
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.forceStop(attemptId, "ended"),
        ),
      );
      await starting;
      await Effect.runPromise(Deferred.succeed(park, undefined));
      const row = await until(
        () => onStore(world, (store) => store.loadAttempt(attemptId, TARGET)),
        (value) => value?.start_refusal !== null,
      );
      expect(row?.start_refusal).toContain("because the goal was ended");
      expect(row?.start_refusal).not.toContain("paused");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Stop worker… during the wind-down is the operator's stop: Stopped by you, the chain paused for the operator", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.stop(started.attemptId, "mine"),
        ),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.stopped_by).toBe("operator");
      expect(row?.stop_reason).toBe("mine");
      const kinds = (await eventsOf(world, intentId)).map((each) => each.kind);
      expect(kinds).toContain("intent.chain.paused");
      expect(kinds).not.toContain("intent.chain.wound_down");
      expect(
        await onStore(world, (store) => store.pauseHeld(intentId)),
      ).toBeUndefined();
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Resume starts a new attempt from the wound-down one, with the Resume after pause brief, its answer and the way to read every earlier attempt", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      const resumed = await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.resume({
            targetId: TARGET,
            intentId,
            fromAttemptId: started.attemptId,
            workerIndex: 0,
            workspace: world.workspace,
            title: "bit: shop",
            startedAutomatically: true,
          }),
        ),
      );
      const brief = await world.briefing(
        resumed.attemptId,
        resumed.harnessSessionId,
      );
      expect(brief).toContain('kind="worker-resume"');
      expect(brief).toContain(
        "The operator paused this goal, and has now resumed it.",
      );
      expect(brief).toContain(
        `Wound down ${started.harnessSessionId}: recorded obs-1; next, try GET /b.`,
      );
      expect(brief).toContain("list_attempts");
      const rows = await attemptsOf(world, intentId);
      expect(rows.map((row) => [row.chain_index, row.resumed_from])).toEqual([
        [0, null],
        [0, started.attemptId],
      ]);
      expect(rows[1]?.started_automatically).toBe(1);
      await release(world, resumed.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("a goal's wind-down, driven (slice 6d)", () => {
  const windDownsOf = (world: World) =>
    world.run(Effect.map(GoalWindDowns, (windDowns) => windDowns));

  const goalOf = (world: World) =>
    onStore(world, (store) => store.loadGoal("goal-1"));

  test("Pause asks every running worker, waits for it, ends its session and finishes the wind-down; the status counts it meanwhile", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      const windDowns = await windDownsOf(world);
      await world.run(windDowns.request(TARGET, "goal-1"));
      await until(
        async () => world.fake.session(started.harnessSessionId).prompts,
        (prompts) =>
          prompts.some((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          ),
      );
      const status = await until(
        async () => windDowns.status("goal-1"),
        (value) => value !== undefined,
      );
      expect(status?.agents).toBe(1);
      expect(status?.deadlineAt).toBeGreaterThan(Date.now() + 50_000);
      expect((await goalOf(world))?.windDown?.why).toBe("paused");
      await release(world, started.harnessSessionId);
      await until(goalOf.bind(null, world), (goal) => goal?.windDown === null);
      expect(windDowns.status("goal-1")).toBeUndefined();
      expect(world.fake.ended).toContain(started.harnessSessionId);
      const wound = (
        await onStore(world, (store) => store.eventsAfter(0, 10_000))
      ).filter((event) => event.kind === "goal.wound_down");
      expect(wound.map((event) => event.payload)).toMatchObject([
        {
          goalId: "goal-1",
          why: "paused",
          settledBy: "drained",
          forceStopped: 0,
        },
      ]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("what outlasts its window is force-stopped; End during the pause's wind-down keeps the clock", async () => {
    const world = newWorld(undefined, { windowMs: 400, tickMs: 25 });
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      const clock = (await goalOf(world))?.windDown?.startedAt;
      await world.run(
        Effect.flatMap(GoalWindDowns, (windDowns) =>
          windDowns.request(TARGET, "goal-1"),
        ),
      );
      await onStore(world, (store) =>
        store.endGoal(HOST, {
          operationId: "op-end",
          goalId: "goal-1",
          status: "ended",
          endedBy: "operator",
          reason: "",
        }),
      );
      const escalated = await goalOf(world);
      expect(escalated?.windDown?.why).toBe("ended");
      expect(escalated?.windDown?.startedAt).toBe(clock ?? -1);
      // The worker never answers: its window runs out.
      await until(goalOf.bind(null, world), (goal) => goal?.windDown === null);
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.force_stopped_at).not.toBeNull();
      expect(row?.status).toBe("interrupted");
      // Asked once, as a pause: End did not ask it again.
      expect(row?.wind_down_why).toBe("paused");
      expect(
        world.fake
          .session(started.harnessSessionId)
          .prompts.filter((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          ),
      ).toHaveLength(1);
      expect(world.fake.ended).toContain(started.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Resume inside the window lets the wound-down work finish first; new work is never asked", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      await world.run(
        Effect.flatMap(GoalWindDowns, (windDowns) =>
          windDowns.request(TARGET, "goal-1"),
        ),
      );
      await until(
        async () => world.fake.session(started.harnessSessionId).prompts,
        (prompts) =>
          prompts.some((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          ),
      );
      await pauseGoal(world, false);
      // A second intent starts while the first winds down, under a cap of two.
      const second = await onStore(world, (store) =>
        Effect.gen(function* () {
          yield* store.saveTargetRunLimit(TARGET, 2);
          yield* store.addIntent(HOST, {
            operationId: "op-second",
            goalId: "goal-1",
            intentId: "int-second",
            question: "Is the coupon checked per account?",
            anchorObservationIds: [],
            addressesDimension: null,
          });
          return "int-second";
        }),
      );
      const other = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, second))),
      );
      await release(world, started.harnessSessionId);
      await until(goalOf.bind(null, world), (goal) => goal?.windDown === null);
      // The new attempt was never asked, and still runs.
      expect(
        world.fake
          .session(other.harnessSessionId)
          .prompts.some((prompt) =>
            prompt.text.includes('kind="wind-down-request"'),
          ),
      ).toBe(false);
      const running = await world.run(
        Effect.flatMap(RunSupervisor, (runs) => runs.running),
      );
      expect(running.map((run) => run.attemptId)).toEqual([other.attemptId]);
      await release(world, other.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a wind-down a stopped server left is finished at the next start, with nothing running", async () => {
    const first = newWorld();
    const intentId = await seed(first, 0);
    const started = await first.run(
      Effect.flatMap(RunSupervisor, (s) => s.start(input(first, intentId))),
    );
    await pauseGoal(first);
    await askWindDown(first, started.attemptId);
    // The process goes mid-wind-down: its finalizers settle what it ran, the row stays open.
    await first.runtime.dispose();
    const second = newWorld(first.base);
    try {
      expect(
        (await onStore(second, (store) => store.loadGoal("goal-1")))?.windDown
          ?.why,
      ).toBe("paused");
      await second.run(
        Effect.flatMap(GoalWindDowns, (windDowns) => windDowns.begin),
      );
      await until(
        () => onStore(second, (store) => store.loadGoal("goal-1")),
        (goal) => goal?.windDown === null,
      );
      const rows = await attemptsOf(second, intentId);
      expect(rows.every((row) => row.status !== "running")).toBe(true);
      const wound = (
        await onStore(second, (store) => store.eventsAfter(0, 10_000))
      ).filter((event) => event.kind === "goal.wound_down");
      expect(wound.map((event) => event.payload)).toMatchObject([
        { goalId: "goal-1", why: "paused", settledBy: "restart" },
      ]);
    } finally {
      await second.runtime.dispose();
    }
  });
});

/* ── A wind-down that does not end the normal way (bug-forge B fix 1) ─────────── */

describe("a wind-down cut off, refused or with several calls in flight (bug-forge B fix 1)", () => {
  const FILE = (base: string) =>
    join(base, "fleet", "targets", TARGET, "hunt.sqlite");

  /** Drives the chain step a restart drives, as `main.ts` does after the sweep. */
  const resumeChains = (world: World) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        s.resumeChains([
          { targetId: TARGET, workspace: world.workspace, title: "bit: shop" },
        ]),
      ),
    );

  const attemptView = async (world: World, intentId: string, index = 0) => {
    const views = await onStore(world, (store) =>
      Effect.flatMap(store.intent(intentId), (intent) =>
        intentViewsOf(store, intent === undefined ? [] : [intent]),
      ),
    );
    return views[0]?.attemptList[index];
  };

  /** Starts the one worker, puts a tool call in flight and asks it to wind down. */
  const busyAndAsked = async (world: World) => {
    const intentId = await seed(world, 0);
    const started = await world.run(
      Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
    );
    world.fake.session(started.harnessSessionId).windDownSilent = true;
    await Bun.sleep(30);
    await narrate(world, started.harnessSessionId, {
      _tag: "toolCall",
      callId: "c-loop",
      tool: "Bash",
      input: JSON.stringify({ command: "for i in 1 2 3; do curl /loop; done" }),
    });
    await Bun.sleep(30);
    await pauseGoal(world);
    const asked = await askWindDown(world, started.attemptId);
    expect(asked._tag).toBe("delivered");
    return { intentId, started };
  };

  /**
   * The process is killed (no finalizer runs; its file is what a snapshot taken now holds),
   * and a new one starts on that file and runs the startup sweep over the attempt, as the
   * harness knows the session and runs nothing on it.
   */
  const killedAndSwept = async (first: World, attemptId: string) => {
    const killed = mkdtempSync(join(tmpdir(), "bit-chain-killed-"));
    directories.push(killed);
    const snapshot = join(killed, "snapshot.sqlite");
    const raw = new Database(FILE(first.base));
    raw.exec(`VACUUM INTO '${snapshot}'`);
    raw.close();
    await first.runtime.dispose();
    cpSync(first.base, killed, { recursive: true });
    for (const suffix of ["-wal", "-shm"])
      if (existsSync(`${FILE(killed)}${suffix}`))
        unlinkSync(`${FILE(killed)}${suffix}`);
    copyFileSync(snapshot, FILE(killed));

    const second = newWorld(killed);
    const left = await onStore(second, (store) =>
      store.loadAttempt(attemptId, TARGET),
    );
    expect(left?.status).toBe("running");
    expect(left?.wind_down_end).toBeNull();
    await onStore(second, (store) =>
      store.recordRecovery({
        attemptId,
        observed: "abandoned",
        proposedStatus: "uncertain",
        detail: "no turn in flight after a restart",
      }),
    );
    return second;
  };

  /** What a restart's chain step and resume must say of an attempt the server cut off. */
  const expectCutOffRecord = async (
    world: World,
    intentId: string,
    attemptId: string,
  ) => {
    const row = await onStore(world, (store) =>
      store.loadAttempt(attemptId, TARGET),
    );
    expect(row?.wind_down_end).toBe("server_stopped");
    expect(row?.uncertain_call).toContain("curl /loop");
    // What read_attempt hands the worker that resumes it.
    if (row === undefined) throw new Error("no attempt");
    expect(attemptWire(row, 1, []).uncertain_calls?.[0]).toContain(
      "curl /loop",
    );
    expect(row.handoff_state).toBe("missing");
    expect(row?.handoff_reason).toBe(
      "the server stopped while it wound down, before it answered the wind-down request; whether its last tool calls took effect is unknown",
    );
    const held = (await eventsOf(world, intentId)).find(
      (event) => event.kind === "intent.chain.wound_down",
    );
    expect(held?.payload).toMatchObject({
      resumeFrom: attemptId,
      woundDown: true,
      end: "server_stopped",
    });
    const history = await historyOf(world, intentId);
    expect(history).toContain(
      "The server stopped while its worker wound down (the goal was paused); whether its last tool calls took effect is unknown. It is open again and keeps its place: when the goal resumes, Worker 1 starts a new attempt from it.",
    );
    expect(history.join("\n")).not.toContain("Its worker wound down");
    const view = await attemptView(world, intentId);
    expect(view?.windDown?.end).toBe("server_stopped");
    expect(view?.windDown?.uncertainCall).toContain("curl /loop");

    // The resumed worker is told the attempt was cut off, and to read it.
    await pauseGoal(world, false);
    const resumed = await world.run(
      Effect.flatMap(RunSupervisor, (runs) =>
        runs.resume({
          targetId: TARGET,
          intentId,
          fromAttemptId: attemptId,
          workerIndex: 0,
          workspace: world.workspace,
          title: "bit: shop",
          startedAutomatically: true,
        }),
      ),
    );
    const brief = await world.briefing(
      resumed.attemptId,
      resumed.harnessSessionId,
    );
    expect(brief).toContain('kind="worker-resume"');
    expect(brief).toContain("was cut off before it answered");
    expect(brief).toContain(
      "No summary: the server stopped while it wound down, before it answered the wind-down request",
    );
    expect(brief).toContain(`read_attempt("${attemptId}")`);
    expect(brief).not.toContain("answered the wind-down request with nothing");
    await release(world, resumed.harnessSessionId);
  };

  test("SIGTERM mid-wind-down: the shutdown records the server's stop and the call in flight; the restart's chain step, history, view and resume brief say so", async () => {
    const first = newWorld();
    const { intentId, started } = await busyAndAsked(first);
    // Its harness reports the loop it aborts as returned (Pi, live): still uncertain.
    first.fake.session(started.harnessSessionId).abortOnInterrupt = "c-loop";
    // The server stops: its shutdown settles the run, and drives no chain step.
    await first.runtime.dispose();
    const second = newWorld(first.base);
    try {
      const settled = await onStore(second, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(settled?.status).toBe("interrupted");
      expect(settled?.wind_down_end).toBe("server_stopped");
      expect(settled?.force_stopped_at).toBeNull();
      expect(settled?.uncertain_call).toContain("curl /loop");
      expect(await resumeChains(second)).toBe(1);
      await second.run(
        Effect.flatMap(GoalWindDowns, (windDowns) => windDowns.begin),
      );
      await until(
        () => onStore(second, (store) => store.loadGoal("goal-1")),
        (goal) => goal?.windDown === null,
      );
      await expectCutOffRecord(second, intentId, started.attemptId);
    } finally {
      await second.runtime.dispose();
    }
  });

  test("SIGKILL mid-wind-down: the sweep records the server's stop and every call kept on the row while it wound down; the chain step, history, view and resume brief say so", async () => {
    const first = newWorld();
    const { intentId, started } = await busyAndAsked(first);
    // A call made after the request is kept on the row too (the narration path).
    await narrate(first, started.harnessSessionId, {
      _tag: "toolCall",
      callId: "c-after",
      tool: "Bash",
      input: JSON.stringify({ command: "curl /after-the-request" }),
    });
    await until(
      () =>
        onStore(first, (store) => store.loadAttempt(started.attemptId, TARGET)),
      (row) =>
        row?.wind_down_open_calls?.includes("/after-the-request") ?? false,
    );
    const second = await killedAndSwept(first, started.attemptId);
    try {
      const swept = await onStore(second, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(swept?.status).toBe("uncertain");
      expect(swept?.wind_down_end).toBe("server_stopped");
      expect(swept?.uncertain_call?.split("\n")).toEqual([
        expect.stringContaining("curl /loop"),
        expect.stringContaining("curl /after-the-request"),
      ]);
      expect(await resumeChains(second)).toBe(1);
      await expectCutOffRecord(second, intentId, started.attemptId);
    } finally {
      await second.runtime.dispose();
    }
  });

  test("SIGKILL mid-wind-down with no call after the request: the call still open at the ask was written then, and the sweep makes it uncertain (review 2, L1)", async () => {
    // The common case live (review 2's R2, all three harnesses): a worker stuck in one long
    // foreground tool that never narrates again after the request. Only the write made at
    // the ask can carry its call across the kill; nothing rewrites it afterwards.
    const first = newWorld();
    const { intentId, started } = await busyAndAsked(first);
    const asked = await onStore(first, (store) =>
      store.loadAttempt(started.attemptId, TARGET),
    );
    expect(asked?.wind_down_open_calls?.split("\n")).toEqual([
      expect.stringContaining("curl /loop"),
    ]);
    const second = await killedAndSwept(first, started.attemptId);
    try {
      const swept = await onStore(second, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(swept?.status).toBe("uncertain");
      expect(swept?.wind_down_end).toBe("server_stopped");
      expect(swept?.uncertain_call?.split("\n")).toEqual([
        expect.stringContaining("for i in 1 2 3; do curl /loop; done"),
      ]);
      expect(await resumeChains(second)).toBe(1);
      await expectCutOffRecord(second, intentId, started.attemptId);
    } finally {
      await second.runtime.dispose();
    }
  });

  test("a harness that will not take the request: recorded as asked with its refusal, force-stopped at the deadline, the intent held in place for Resume", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await pauseGoal(world);
      world.fake.refuseSteers(true);
      const asked = await askWindDown(world, started.attemptId);
      expect(asked._tag).toBe("undelivered");
      const recorded = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(recorded?.wind_down_at).not.toBeNull();
      expect(recorded?.wind_down_refused).toContain(
        "the harness would not take it",
      );
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.forceStop(started.attemptId),
        ),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.status).toBe("interrupted");
      expect(row?.wind_down_end).toBe("force_stopped");
      expect(row?.handoff_reason).toBe(
        "its harness would not take the wind-down request, and it was force-stopped when the window ran out",
      );
      const kinds = (await eventsOf(world, intentId)).map((each) => each.kind);
      expect(kinds).toContain("intent.chain.wound_down");
      expect(kinds).not.toContain("intent.chain.paused");
      expect(
        await onStore(world, (store) => store.pauseHeld(intentId)),
      ).toMatchObject({ resumeFrom: started.attemptId, workerIndex: 0 });
      const history = await historyOf(world, intentId);
      expect(history).toContain(
        "Its worker's harness would not take the wind-down request, and it was force-stopped when the wind-down ran out (the goal was paused). It is open again and keeps its place: when the goal resumes, Worker 1 starts a new attempt from it.",
      );
      expect(history.join("\n")).not.toContain("the server stopped");
      const view = await attemptView(world, intentId);
      expect(view?.windDown?.refused).toContain(
        "the harness would not take it",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a force-stop with parallel calls in flight records every one of them as uncertain", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      world.fake.session(started.harnessSessionId).windDownSilent = true;
      await Bun.sleep(30);
      for (const [callId, path] of [
        ["c-1", "/one"],
        ["c-2", "/two"],
        ["c-3", "/three"],
      ] as const)
        await narrate(world, started.harnessSessionId, {
          _tag: "toolCall",
          callId,
          tool: "Bash",
          input: JSON.stringify({ command: `curl ${path}` }),
        });
      await narrate(world, started.harnessSessionId, {
        _tag: "toolResult",
        callId: "c-2",
        tool: "Bash",
        output: "200",
        failed: false,
      });
      await Bun.sleep(30);
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.forceStop(started.attemptId),
        ),
      );
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      const row = await onStore(world, (store) =>
        store.loadAttempt(started.attemptId, TARGET),
      );
      expect(row?.uncertain_call?.split("\n")).toEqual([
        expect.stringContaining("curl /one"),
        expect.stringContaining("curl /three"),
      ]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a resume keeps the model the operator picked by hand on Run; a resume at another worker does not", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 1);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.start({ ...input(world, intentId), model: "picked-by-hand" }),
        ),
      );
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      expect(
        (await onStore(world, (store) => store.pauseHeld(intentId)))?.pick,
      ).toEqual({
        instanceId: null,
        model: "picked-by-hand",
        modelOptions: null,
      });
      await pauseGoal(world, false);
      const resumed = await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.resume({
            targetId: TARGET,
            intentId,
            fromAttemptId: started.attemptId,
            workerIndex: 0,
            workspace: world.workspace,
            title: "bit: shop",
            startedAutomatically: true,
          }),
        ),
      );
      const rows = await attemptsOf(world, intentId);
      expect(rows.map((row) => row.model_id)).toEqual([
        "picked-by-hand",
        "picked-by-hand",
      ]);
      // A second pause and resume keeps it too: the resumed attempt recorded the pick.
      await pauseGoal(world);
      await askWindDown(world, resumed.attemptId);
      await release(world, resumed.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
      );
      await pauseGoal(world, false);
      // The operator resumes it at worker 2 instead: that worker's own pill.
      const other = await world.run(
        Effect.flatMap(RunSupervisor, (runs) =>
          runs.resume({
            targetId: TARGET,
            intentId,
            fromAttemptId: resumed.attemptId,
            workerIndex: 1,
            workspace: world.workspace,
            title: "bit: shop",
          }),
        ),
      );
      expect(
        (await attemptsOf(world, intentId)).map((row) => row.model_id),
      ).toEqual(["picked-by-hand", "picked-by-hand", "model-2"]);
      await release(world, other.harnessSessionId);
    } finally {
      await world.runtime.dispose();
    }
  });
});
