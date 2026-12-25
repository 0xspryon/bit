/**
 * The worker chain, driven through the real run supervisor and a real target store against
 * a scripted harness (see `workerChain.test.ts`): what reaches a running worker:
 * steer_attempt and message_worker's delivery, critical actions that wait for the operator,
 * and the operator's own message.
 *
 * Split from `workerChain.test.ts` by what it tests (Follow-ups K); the shared world and
 * harness are in `workerChainTestKit.ts`.
 */
import { builtInGoalSettings } from "@bit/contracts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  PubSub,
  Stream,
} from "effect";
import { historyLine, intentViewsOf } from "../http/intentViews";
import { attemptWire } from "../mcp/attemptReads";
import { roundChainOf } from "../persistence/chainStore";
import { callerScopeOf } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { RunNarrations } from "./narration";
import { AttemptSettlements } from "./steering";
import { GoalConversations } from "../plan/goalConversation";
import {
  CriticalActionRefused,
  GoalCriticalActions,
  goalAgentStopAction,
  goalAgentStopReason,
} from "../plan/criticalActions";
import {
  APPROVE_ONCE,
  CRITICAL_FIELD_KEY,
  DENY,
  DONT_STOP,
  READ_ONLY_INSTEAD,
  RESTART_WITHDRAWN_OUTCOME,
  STOP_WORKER,
} from "../plan/criticalQuestion";
import { AttemptSteerRefused, RunSupervisor } from "./supervisor";
import {
  askWindDown,
  attemptsOf,
  endIt,
  input,
  intentOf,
  messageWorker,
  narrate,
  newWorld,
  observe,
  onStore,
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
  type World,
} from "./workerChainTestKit";

afterEach(removeTestDirectories);

describe("steer_attempt's delivery: deliver, then record", () => {
  /** A planner round on the goal, for the steers' round. */
  const round = (world: World, goalId: string, roundId: string) =>
    onStore(world, (store) =>
      store.openRound(
        { callerScope: `${TARGET}/operator`, targetId: TARGET },
        {
          goalId,
          roundId,
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          chain: roundChainOf(builtInGoalSettings()),
        },
      ),
    );

  const steer = (
    world: World,
    over: {
      readonly attemptId: string;
      readonly goalId?: string;
      readonly roundId?: string;
      readonly operationId?: string;
    },
  ) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        Effect.result(
          s.steer({
            targetId: TARGET,
            goalId: over.goalId ?? "goal-1",
            roundId: over.roundId ?? "round-1",
            attemptId: over.attemptId,
            message: "Stay on /api/v2.",
            callerScope: `${TARGET}/round/${over.roundId ?? "round-1"}`,
            operationId: over.operationId ?? "op-steer",
            messageId: `m-${over.operationId ?? "op-steer"}`,
          }),
        ),
      ),
    );

  test("a steer reaches the running worker, is recorded after, and only once per round", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await round(world, "goal-1", "round-1");
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );

      // The harness refuses: nothing is recorded.
      world.fake.refuseSteers(true);
      const refused = await steer(world, { attemptId: started.attemptId });
      expect(refused._tag).toBe("Failure");
      expect((refused as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "not_delivered",
      );
      expect(
        await onStore(world, (store) => store.attemptSteersForGoal("goal-1")),
      ).toEqual([]);

      // The harness takes it: it is in the session, then on the record.
      world.fake.refuseSteers(false);
      const delivered = await steer(world, { attemptId: started.attemptId });
      expect(delivered._tag).toBe("Success");
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      expect(prompts.at(-1)?.text).toContain('kind="attempt-steer"');
      expect(prompts.at(-1)?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      const recorded = await onStore(world, (store) =>
        store.attemptSteersForGoal("goal-1"),
      );
      expect(recorded.map((row) => row.message)).toEqual(["Stay on /api/v2."]);

      // A second steer in the same round is refused and not sent.
      const again = await steer(world, {
        attemptId: started.attemptId,
        operationId: "op-steer-2",
      });
      expect((again as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "already_steered",
      );
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        prompts.length,
      );

      // Another goal's round may not steer it.
      const crossed = await steer(world, {
        attemptId: started.attemptId,
        goalId: "goal-other",
        operationId: "op-steer-3",
      });
      expect((crossed as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "other_goal",
      );

      // Once it has settled, nothing steers it.
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      const late = await steer(world, {
        attemptId: started.attemptId,
        roundId: "round-1",
        operationId: "op-steer-4",
      });
      expect((late as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "not_running",
      );
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("message_worker's delivery (slice 6a): deliver, then record, with the session", () => {
  const message = (
    world: World,
    over: {
      readonly attemptId: string;
      readonly goalId?: string;
      readonly operationId?: string;
      readonly actionId?: string | null;
    },
  ) =>
    world.run(
      Effect.flatMap(RunSupervisor, (s) =>
        Effect.result(
          s.goalMessage({
            targetId: TARGET,
            goalId: over.goalId ?? "goal-1",
            goalSessionId: "gas_one",
            attemptId: over.attemptId,
            message: "Also read the export route.",
            why: "the operator asked",
            actionId: over.actionId ?? null,
            callerScope: `${TARGET}/goal/${over.goalId ?? "goal-1"}/gas_one`,
            operationId: over.operationId ?? "op-msg",
            messageId: `m-${over.operationId ?? "op-msg"}`,
          }),
        ),
      ),
    );

  test("a message reaches the running worker, is recorded after with its session, and never crosses goals", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await onStore(world, (store) =>
        store.recordGoalSession({
          goalSessionId: "gas_one",
          goalId: "goal-1",
          targetId: TARGET,
          harnessSessionId: "ses_goal_agent",
          harnessInstanceId: null,
          model: "scripted/model",
        }),
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const before = world.fake.session(started.harnessSessionId).prompts
        .length;

      // The harness refuses: nothing is recorded.
      world.fake.refuseSteers(true);
      const refused = await message(world, { attemptId: started.attemptId });
      expect(refused._tag).toBe("Failure");
      expect((refused as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "not_delivered",
      );
      expect(
        await onStore(world, (store) =>
          store.attemptGoalMessagesForIntent(intentId),
        ),
      ).toEqual([]);

      // Another goal's agent may not message it: nothing is sent.
      world.fake.refuseSteers(false);
      const crossed = await message(world, {
        attemptId: started.attemptId,
        goalId: "goal-other",
        operationId: "op-msg-x",
      });
      expect((crossed as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "other_goal",
      );
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        before,
      );

      // The harness takes it: it is in the session, in its own bit-only tag, then on the
      // record with the session that sent it.
      const delivered = await message(world, { attemptId: started.attemptId });
      expect(delivered._tag).toBe("Success");
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      expect(prompts.at(-1)?.text).toContain('kind="goal-agent-message"');
      expect(prompts.at(-1)?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      const recorded = await onStore(world, (store) =>
        store.attemptGoalMessagesForIntent(intentId),
      );
      expect(
        recorded.map((row) => [row.goalSessionId, row.message, row.critical]),
      ).toEqual([["gas_one", "Also read the export route.", false]]);
      // Its history names the goal agent.
      const events = await onStore(world, (store) =>
        store.intentEvents(intentId),
      );
      expect(events.some((event) => event.kind === "intent.goal_message")).toBe(
        true,
      );

      // A retry under the same message id sends nothing again.
      const again = await message(world, { attemptId: started.attemptId });
      expect(again._tag).toBe("Success");
      expect(world.fake.session(started.harnessSessionId).prompts).toHaveLength(
        prompts.length,
      );

      // Once it has settled, nothing messages it.
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      const late = await message(world, {
        attemptId: started.attemptId,
        operationId: "op-msg-late",
      });
      expect((late as { failure: AttemptSteerRefused }).failure.reason).toBe(
        "not_running",
      );
    } finally {
      await world.runtime.dispose();
    }
  });
});

/* ── Critical actions (goal-loop slice 6a): only the operator's answer acts ─────── */

describe("critical actions: a critical message waits for Approve once, a stop for the operator's yes", () => {
  /** What bit told each goal-agent session, in order (its bit-only answers). */
  const told: { goalSessionId: string; text: string }[] = [];
  /** The goal-agent sessions this process holds, as the stub answers `live`. */
  const held = new Set(["gas_one", "gas_two"]);
  /**
   * Whether the stub's sessions take a message into the conversation at once (slice 6b: bit's
   * answer is told only when taken). Off where a stopping server loses it from the queue.
   */
  let takes = true;
  /**
   * When set, a send into a goal-agent session hangs until it is released, as a Pi goal
   * agent whose process stopped answering does (goal port P8, P7 review L1).
   */
  let hangSends: Deferred.Deferred<void> | undefined;
  const unused = () => Effect.die(new Error("not used by these tests"));
  /** The goal conversations, as far as critical actions use them: two held sessions. */
  const conversations = Layer.succeed(
    GoalConversations,
    GoalConversations.of({
      send: (input) =>
        Effect.gen(function* () {
          told.push({
            goalSessionId: input.goalSessionId ?? "",
            text: input.text,
          });
          if (hangSends !== undefined) yield* Deferred.await(hangSends);
          if (takes && input.onTaken !== undefined) yield* input.onTaken;
          return {
            targetId: input.targetId,
            goalId: input.goalId,
            goalSessionId: input.goalSessionId ?? "",
            harnessSessionId: "ses_goal_agent",
            instanceId: "stub",
            providerId: "stub",
            modelId: "stub",
            conversation: "continued" as const,
            priorUnavailable: false,
            note: "",
            acceptedAt: 0,
          };
        }),
      live: (goalSessionId) =>
        held.has(goalSessionId)
          ? { sessionId: `ses_${goalSessionId}`, model: "m", goalId: "goal-1" }
          : undefined,
      liveForGoal: () => [],
      status: () => Effect.succeed({ _tag: "not_live" } as const),
      sessions: () => unused(),
      endSession: () => unused(),
      closeGoal: () => Effect.void,
      close: () => Effect.void,
      answerQuestion: () => unused(),
      dismissQuestion: () => unused(),
      replay: () => unused(),
      stopTurn: () => unused(),
      switchModel: () => unused(),
      operatorInputs: () => Effect.succeed(0),
    }),
  );
  const criticalLayer = GoalCriticalActions.layer.pipe(
    Layer.provide(conversations),
  );
  /**
   * One critical-action service for a whole test, beside the world's supervisor: what
   * hears attempts settle and shares one set of permits across concurrent answers.
   */
  const lasting = async (world: World) => {
    const context = await world.runtime.runPromise(
      Effect.context<
        TargetStores | RunSupervisor | RunNarrations | AttemptSettlements
      >(),
    );
    const runtime = ManagedRuntime.make(
      criticalLayer.pipe(Layer.provide(Layer.succeedContext(context))),
    );
    const run = <A, E>(
      use: (actions: GoalCriticalActions["Service"]) => Effect.Effect<A, E>,
    ) =>
      runtime.runPromise(
        Effect.result(Effect.flatMap(GoalCriticalActions, use)),
      );
    // Built now, so it listens before anything settles.
    await runtime.runPromise(
      Effect.flatMap(GoalCriticalActions, () => Effect.void),
    );
    return { runtime, run };
  };
  const critical = <A, E>(
    world: World,
    use: (actions: GoalCriticalActions["Service"]) => Effect.Effect<A, E>,
  ) =>
    world.runtime.runPromise(
      Effect.result(
        Effect.flatMap(GoalCriticalActions, use).pipe(
          Effect.provide(criticalLayer),
        ),
      ),
    );
  const caller = (goalSessionId: string, goalId = "goal-1") => ({
    _tag: "goal" as const,
    callerScope: callerScopeOf({
      _tag: "goal",
      targetId: TARGET,
      goalId,
      goalSessionId,
    }),
    targetId: TARGET,
    goalId,
    goalSessionId,
  });
  const sessions = (world: World) =>
    onStore(world, (store) =>
      Effect.forEach(["gas_one", "gas_two"], (goalSessionId) =>
        store.recordGoalSession({
          goalSessionId,
          goalId: "goal-1",
          targetId: TARGET,
          harnessSessionId: `ses_${goalSessionId}`,
          harnessInstanceId: null,
          model: "m",
        }),
      ),
    );
  const ask = (
    world: World,
    input: {
      readonly session: string;
      readonly attemptId: string;
      readonly operationId: string;
      readonly kind?: "message" | "stop";
      readonly goalId?: string;
    },
  ) =>
    critical(world, (actions) =>
      actions.request({
        caller: caller(input.session, input.goalId),
        kind: input.kind ?? "message",
        attemptId: input.attemptId,
        message:
          (input.kind ?? "message") === "message"
            ? "Change the memo on account B's invoice, then put it back."
            : null,
        why: "it writes to another account's data",
        operationId: input.operationId,
      }),
    );
  const answer = (world: World, actionId: string, choice: string) =>
    critical(world, (actions) =>
      actions.answer({
        targetId: TARGET,
        goalId: "goal-1",
        actionId,
        answers: { [CRITICAL_FIELD_KEY]: [choice] },
      }),
    );
  const actionOf = (world: World, actionId: string) =>
    onStore(world, (store) => store.criticalAction(actionId));
  const workerPrompts = (world: World, sessionId: string) =>
    world.fake
      .session(sessionId)
      .prompts.filter((prompt) =>
        prompt.text.includes('kind="goal-agent-message"'),
      );

  test("nothing is sent before Approve once, nor after Read-only, a dismissal or the session ending; Approve once sends that one message", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );

      // Asked: pending, in the dock, and nothing reached the worker or the record.
      const first = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "op-1",
      });
      expect(first._tag).toBe("Success");
      if (first._tag !== "Success") return;
      expect(first.success.action.state).toBe("pending");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      expect(
        await onStore(world, (store) =>
          store.pendingCriticalActions({ goalId: "goal-1" }),
        ),
      ).toHaveLength(1);
      // It is what puts Needs you on the goal until it is answered.
      expect(
        (await onStore(world, (store) => store.loadGoal("goal-1")))?.attention
          .reasons,
      ).toContainEqual({ kind: "critical_action", count: 1 });

      // Read-only instead: nothing sent, the agent told it must not ask for a write.
      const readOnly = await answer(
        world,
        first.success.action.actionId,
        READ_ONLY_INSTEAD,
      );
      expect(readOnly._tag).toBe("Success");
      expect(
        (await actionOf(world, first.success.action.actionId))?.state,
      ).toBe("read_only");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      expect(told.at(-1)?.goalSessionId).toBe("gas_one");
      expect(told.at(-1)?.text).toContain('kind="critical-action-answer"');
      expect(told.at(-1)?.text).toContain(
        "must not ask the worker for a write",
      );
      // A second answer to the same action does nothing more.
      const late = await answer(
        world,
        first.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(late._tag).toBe("Failure");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);

      // A dismissal: nothing sent.
      const second = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "op-2",
      });
      if (second._tag !== "Success") throw new Error("not asked");
      const dismissed = await critical(world, (actions) =>
        actions.dismiss({
          targetId: TARGET,
          goalId: "goal-1",
          actionId: second.success.action.actionId,
        }),
      );
      expect(dismissed._tag).toBe("Success");
      expect(
        (await actionOf(world, second.success.action.actionId))?.state,
      ).toBe("dismissed");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);

      // The session ending: its pending action is withdrawn, and an Approve after it is
      // refused — nothing sent.
      const third = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "op-3",
      });
      if (third._tag !== "Success") throw new Error("not asked");
      await onStore(world, (store) =>
        store.endGoalSession("gas_one", "operator"),
      );
      // Withdrawn by the service after the end is recorded (fix 2), as End session does.
      const ended = await critical(world, (actions) =>
        actions.withdrawForSession(TARGET, "gas_one"),
      );
      expect(ended._tag === "Success" && ended.success).toBe(1);
      expect(
        (await actionOf(world, third.success.action.actionId))?.state,
      ).toBe("withdrawn");
      const afterEnd = await answer(
        world,
        third.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(afterEnd._tag).toBe("Failure");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      expect(
        await onStore(world, (store) =>
          store.attemptGoalMessagesForIntent(intentId),
        ),
      ).toEqual([]);

      // Approve once, in another session: exactly that message is delivered, recorded with
      // its session and the approval.
      const fourth = await ask(world, {
        session: "gas_two",
        attemptId: started.attemptId,
        operationId: "op-4",
      });
      if (fourth._tag !== "Success") throw new Error("not asked");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      const approved = await answer(
        world,
        fourth.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(approved._tag).toBe("Success");
      const sent = workerPrompts(world, started.harnessSessionId);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("account B's invoice");
      expect(sent[0]?.text).toContain("The operator approved this one message");
      const recorded = await onStore(world, (store) =>
        store.attemptGoalMessagesForIntent(intentId),
      );
      expect(
        recorded.map((row) => [row.goalSessionId, row.critical, row.actionId]),
      ).toEqual([["gas_two", true, fourth.success.action.actionId]]);
      expect(
        (await actionOf(world, fourth.success.action.actionId))?.state,
      ).toBe("approved");
      // The approval covered that one message: answering it again sends nothing more.
      const twice = await answer(
        world,
        fourth.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(twice._tag).toBe("Failure");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      // Answered: nothing is pending, and Needs you has moved off.
      expect(
        (
          await onStore(world, (store) => store.loadGoal("goal-1"))
        )?.attention.reasons.map((each) => each.kind),
      ).not.toContain("critical_action");
    } finally {
      await world.runtime.dispose();
    }
  });

  test("request_worker_stop stops nothing without the operator's yes; Stop worker stops it with the reason", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const running = () =>
        world.run(
          Effect.flatMap(RunSupervisor, (s) =>
            Effect.map(s.running, (all) =>
              all.some((entry) => entry.attemptId === started.attemptId),
            ),
          ),
        );

      const no = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "stop-1",
        kind: "stop",
      });
      if (no._tag !== "Success") throw new Error("not asked");
      expect(await running()).toBe(true);
      await answer(world, no.success.action.actionId, DONT_STOP);
      expect(await running()).toBe(true);
      expect((await actionOf(world, no.success.action.actionId))?.state).toBe(
        "denied",
      );

      const putAway = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "stop-2",
        kind: "stop",
      });
      if (putAway._tag !== "Success") throw new Error("not asked");
      await critical(world, (actions) =>
        actions.dismiss({
          targetId: TARGET,
          goalId: "goal-1",
          actionId: putAway.success.action.actionId,
        }),
      );
      expect(await running()).toBe(true);

      const yes = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "stop-3",
        kind: "stop",
      });
      if (yes._tag !== "Success") throw new Error("not asked");
      const stopped = await answer(
        world,
        yes.success.action.actionId,
        STOP_WORKER,
      );
      expect(stopped._tag).toBe("Success");
      expect(await running()).toBe(false);
      const row = (await attemptsOf(world, intentId))[0];
      // bit's facts only on the record agents read back (fix 3, M2).
      expect(row?.stop_reason).toBe(
        `stopped by the operator at the goal agent's request (action ${yes.success.action.actionId})`,
      );
      expect(told.at(-1)?.text).toContain("They chose Stop worker");
      expect(told.at(-1)?.text).toContain("at your request");
      // The agent's reason is in nothing an agent reads: not bit's answer, not the record.
      for (const text of told.map((each) => each.text))
        expect(text).not.toContain("it writes to another account's data");
      if (row !== undefined)
        expect(JSON.stringify(attemptWire(row, 1, []))).not.toContain(
          "it writes to another account",
        );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an operation id replays only its own request: another message, kind or attempt is a conflict (fix 1, M1)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await seed(world, 0, "goal-2");
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const request = (over: {
        readonly kind?: "message" | "stop";
        readonly message?: string | null;
        readonly attemptId?: string;
      }) =>
        critical(world, (actions) =>
          actions.request({
            caller: caller("gas_one"),
            kind: over.kind ?? "message",
            attemptId: over.attemptId ?? started.attemptId,
            message:
              over.message === undefined
                ? "Change account B's memo."
                : over.message,
            why: "it writes to another account's data",
            operationId: "op-same",
          }),
        );
      const first = await request({});
      expect(first._tag).toBe("Success");
      const replay = await request({});
      expect(replay._tag).toBe("Success");
      if (first._tag === "Success" && replay._tag === "Success") {
        expect(replay.success.replayed).toBe(true);
        expect(replay.success.action.actionId).toBe(
          first.success.action.actionId,
        );
      }
      for (const over of [
        { message: "Delete account B's invoices." },
        { kind: "stop" as const, message: null },
        { attemptId: "attempt-elsewhere" },
      ]) {
        const crossed = await request(over);
        expect(crossed._tag).toBe("Failure");
        if (crossed._tag === "Failure")
          expect((crossed.failure as CriticalActionRefused).reason).toBe(
            "conflict",
          );
      }
      // Nothing new docked: one action, with the first message.
      const pending = await onStore(world, (store) =>
        store.pendingCriticalActions({ goalId: "goal-1" }),
      );
      expect(pending.map((action) => action.message)).toEqual([
        "Change account B's memo.",
      ]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an attempt that settles withdraws its pending action at once, and says so once (fix 1, Q3)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await service.run((actions) =>
        actions.request({
          caller: caller("gas_one"),
          kind: "message",
          attemptId: started.attemptId,
          message: "Change account B's memo.",
          why: "it writes to another account's data",
          operationId: "op-q3",
        }),
      );
      if (asked._tag !== "Success") throw new Error("not asked");
      await release(world, started.harnessSessionId);
      const withdrawn = await until(
        () =>
          onStore(world, (store) =>
            store.criticalAction(asked.success.action.actionId),
          ),
        (action) => action?.state === "withdrawn",
      );
      expect(withdrawn?.outcome).toContain("attempt settled");
      expect(
        (
          await onStore(world, (store) => store.loadGoal("goal-1"))
        )?.attention.reasons.map((each) => each.kind) ?? [],
      ).not.toContain("critical_action");
      await until(
        async () => told.length,
        (count) => count > 0,
      );
      expect(
        told.filter((each) => each.text.includes("was withdrawn")),
      ).toHaveLength(1);
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("the goal ending withdraws its actions; an Approve once after it delivers nothing (fix 1)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const ask = (operationId: string) =>
        service.run((actions) =>
          actions.request({
            caller: caller("gas_one"),
            kind: "message",
            attemptId: started.attemptId,
            message: "Change account B's memo.",
            why: "it writes to another account's data",
            operationId,
          }),
        );
      const first = await ask("op-end-1");
      if (first._tag !== "Success") throw new Error("not asked");
      const withdrawn = await service.run((actions) =>
        actions.withdrawForGoal(TARGET, "goal-1"),
      );
      expect(withdrawn._tag === "Success" && withdrawn.success).toBe(1);
      // An Approve once after the goal's end: refused, nothing sent.
      const second = await ask("op-end-2");
      if (second._tag !== "Success") throw new Error("not asked");
      await onStore(world, (store) =>
        store.endGoal(
          { callerScope: `${TARGET}/operator`, targetId: TARGET },
          {
            operationId: "op-end-goal",
            goalId: "goal-1",
            status: "ended",
            endedBy: "operator",
            reason: "enough",
          },
        ),
      );
      for (const actionId of [
        first.success.action.actionId,
        second.success.action.actionId,
      ]) {
        const approved = await service.run((actions) =>
          actions.answer({
            targetId: TARGET,
            goalId: "goal-1",
            actionId,
            answers: { [CRITICAL_FIELD_KEY]: [APPROVE_ONCE] },
          }),
        );
        expect(approved._tag).toBe("Failure");
      }
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      expect(
        (
          await onStore(world, (store) =>
            store.criticalAction(second.success.action.actionId),
          )
        )?.state,
      ).toBe("withdrawn");
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("an answer is never sent into a session this process does not hold: the record keeps it (fix 1)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await service.run((actions) =>
        actions.request({
          caller: caller("gas_two"),
          kind: "message",
          attemptId: started.attemptId,
          message: "Change account B's memo.",
          why: "it writes to another account's data",
          operationId: "op-cold",
        }),
      );
      if (asked._tag !== "Success") throw new Error("not asked");
      held.delete("gas_two");
      try {
        const answered = await service.run((actions) =>
          actions.answer({
            targetId: TARGET,
            goalId: "goal-1",
            actionId: asked.success.action.actionId,
            answers: { [CRITICAL_FIELD_KEY]: [READ_ONLY_INSTEAD] },
          }),
        );
        expect(answered._tag).toBe("Success");
        expect(told).toEqual([]);
        expect(
          (
            await onStore(world, (store) =>
              store.criticalAction(asked.success.action.actionId),
            )
          )?.state,
        ).toBe("read_only");
      } finally {
        held.add("gas_two");
      }
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("an invalid answer racing two Approves sends one message and tells the agent once (fix 1)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await service.run((actions) =>
        actions.request({
          caller: caller("gas_one"),
          kind: "message",
          attemptId: started.attemptId,
          message: "Change account B's memo.",
          why: "it writes to another account's data",
          operationId: "op-race",
        }),
      );
      if (asked._tag !== "Success") throw new Error("not asked");
      const answer = (choice: readonly string[]) =>
        service.run((actions) =>
          actions.answer({
            targetId: TARGET,
            goalId: "goal-1",
            actionId: asked.success.action.actionId,
            answers: { [CRITICAL_FIELD_KEY]: choice },
          }),
        );
      const outcomes = await Promise.all([
        answer([]),
        answer([APPROVE_ONCE]),
        answer([APPROVE_ONCE]),
      ]);
      expect(outcomes.map((outcome) => outcome._tag).sort()).toEqual([
        "Failure",
        "Failure",
        "Success",
      ]);
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      expect(
        told.filter((each) => each.text.includes("They chose Approve once")),
      ).toHaveLength(1);
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  /* ── Fix 2 ───────────────────────────────────────────────────────────── */

  /** A message sent at once through the service, under one operation id. */
  const sendNow = (
    world: World,
    attemptId: string,
    operationId: string,
    message = "Change the memo on account B's invoice, then put it back.",
  ) =>
    critical(world, (actions) =>
      actions.messageNow({
        targetId: TARGET,
        goalId: "goal-1",
        goalSessionId: "gas_one",
        attemptId,
        message,
        why: "it writes to another account's data",
        actionId: null,
        callerScope: caller("gas_one").callerScope,
        operationId,
        messageId: `msg-${operationId}`,
      }),
    );

  test("an operation id is one request across both tables: critical then sent at once is a conflict, and Approve once delivers once (fix 2, F1)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "m1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      // The same text, the same op id, critical:false: refused, nothing sent.
      const bypass = await sendNow(world, started.attemptId, "m1");
      expect(bypass._tag).toBe("Failure");
      if (bypass._tag === "Failure")
        expect(bypass.failure.reason).toBe("conflict");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
      // Approve once delivers exactly one message; a retry of the bypass still sends none.
      const approved = await answer(
        world,
        asked.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(approved._tag).toBe("Success");
      const again = await sendNow(world, started.attemptId, "m1");
      expect(again._tag).toBe("Failure");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      const recorded = await onStore(world, (store) =>
        store.attemptGoalMessagesForIntent(intentId),
      );
      expect(recorded.map((row) => row.critical)).toEqual([true]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("sent at once then critical under the same op id is a conflict; the same message replays, another conflicts (fix 2, F1)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const sent = await sendNow(world, started.attemptId, "m2");
      expect(sent._tag === "Success" && sent.success.delivered).toBe(true);
      const critical_ = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "m2",
      });
      expect(critical_._tag).toBe("Failure");
      if (critical_._tag === "Failure")
        expect((critical_.failure as CriticalActionRefused).reason).toBe(
          "conflict",
        );
      const stop = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "m2",
        kind: "stop",
      });
      expect(stop._tag).toBe("Failure");
      const replay = await sendNow(world, started.attemptId, "m2");
      expect(replay._tag === "Success" && replay.success.delivered).toBe(false);
      const other = await sendNow(
        world,
        started.attemptId,
        "m2",
        "Delete account B's invoices.",
      );
      expect(other._tag).toBe("Failure");
      if (other._tag === "Failure")
        expect(other.failure.reason).toBe("conflict");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      expect(
        await onStore(world, (store) =>
          store.pendingCriticalActions({ goalId: "goal-1" }),
        ),
      ).toEqual([]);
    } finally {
      await world.runtime.dispose();
    }
  });

  /**
   * An Approve once held between its claim and its record: the message is on its way to
   * the worker when the withdrawal runs. Answered by a service of its own — its own permits —
   * so only the row's claim stands between the two.
   */
  const approveHeld = async (world: World, actionId: string) => {
    const park = Deferred.makeUnsafe<void>();
    world.fake.knobs.promptParked = Deferred.makeUnsafe<void>();
    world.fake.knobs.parkPrompt = park;
    const approving = answer(world, actionId, APPROVE_ONCE);
    await Effect.runPromise(Deferred.await(world.fake.knobs.promptParked));
    return {
      approving,
      deliver: () => Effect.runPromise(Deferred.succeed(park, undefined)),
    };
  };

  const withdrawals: readonly {
    readonly name: string;
    readonly withdraw: (
      world: World,
      service: Awaited<ReturnType<typeof lasting>>,
      attemptId: string,
    ) => Promise<unknown>;
  }[] = [
    {
      name: "End session",
      withdraw: async (world, service) => {
        await onStore(world, (store) =>
          store.endGoalSession("gas_one", "operator"),
        );
        await service.run((actions) =>
          actions.withdrawForSession(TARGET, "gas_one"),
        );
      },
    },
    {
      name: "the goal's end",
      withdraw: async (world, service) => {
        await onStore(world, (store) =>
          store.endGoal(
            { callerScope: `${TARGET}/operator`, targetId: TARGET },
            {
              operationId: "op-end-goal",
              goalId: "goal-1",
              status: "ended",
              endedBy: "operator",
              reason: "enough",
            },
          ),
        );
        await service.run((actions) =>
          actions.withdrawForGoal(TARGET, "goal-1"),
        );
      },
    },
    {
      name: "the attempt settling",
      withdraw: async (world, _service, attemptId) => {
        await world.runtime.runPromise(
          Effect.flatMap(AttemptSettlements, (hub) =>
            PubSub.publish(hub.published, {
              targetId: TARGET,
              attemptId,
              status: "succeeded",
            }),
          ),
        );
      },
    },
  ];

  for (const each of withdrawals) {
    test(`${each.name} after Approve once claimed it: delivered and answered, never also withdrawn (fix 2, F2)`, async () => {
      told.length = 0;
      const world = newWorld();
      const service = await lasting(world);
      try {
        const intentId = await seed(world, 0);
        await sessions(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        const asked = await ask(world, {
          session: "gas_one",
          attemptId: started.attemptId,
          operationId: "op-race",
        });
        if (asked._tag !== "Success") throw new Error("not asked");
        const actionId = asked.success.action.actionId;
        const held = await approveHeld(world, actionId);
        await each.withdraw(world, service, started.attemptId);
        // Give a withdrawal that would wrongly win the time to land.
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect((await actionOf(world, actionId))?.state).toBe("pending");
        await held.deliver();
        expect((await held.approving)._tag).toBe("Success");
        const row = await actionOf(world, actionId);
        expect([row?.state, row?.outcome, row?.claim]).toEqual([
          "approved",
          "delivered",
          "approving",
        ]);
        expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
        expect(
          told.filter((one) => one.text.includes("was withdrawn")),
        ).toEqual([]);
        const settled = (
          await onStore(world, (store) => store.intentEvents(intentId))
        ).filter((event) => event.kind === "intent.critical_action.settled");
        expect(settled).toHaveLength(1);
      } finally {
        await service.runtime.dispose();
        await world.runtime.dispose();
      }
    });

    test(`${each.name} before Approve once: withdrawn and nothing sent (fix 2, F2)`, async () => {
      told.length = 0;
      const world = newWorld();
      const service = await lasting(world);
      try {
        const intentId = await seed(world, 0);
        await sessions(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        const asked = await ask(world, {
          session: "gas_one",
          attemptId: started.attemptId,
          operationId: "op-race",
        });
        if (asked._tag !== "Success") throw new Error("not asked");
        const actionId = asked.success.action.actionId;
        await each.withdraw(world, service, started.attemptId);
        await until(
          () => actionOf(world, actionId),
          (row) => row?.state === "withdrawn",
        );
        const approved = await answer(world, actionId, APPROVE_ONCE);
        expect(approved._tag).toBe("Failure");
        const row = await actionOf(world, actionId);
        expect([row?.state, row?.claim]).toEqual(["withdrawn", null]);
        expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
        expect(
          await onStore(world, (store) =>
            store.attemptGoalMessagesForIntent(intentId),
          ),
        ).toEqual([]);
      } finally {
        await service.runtime.dispose();
        await world.runtime.dispose();
      }
    });
  }

  test("the startup sweep withdraws a stopped server's open actions, records its cut approval as uncertain, and leaves this process's alone (fix 2)", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const ids: string[] = [];
      for (const operationId of ["sw-1", "sw-2"]) {
        const asked = await ask(world, {
          session: "gas_one",
          attemptId: started.attemptId,
          operationId,
        });
        if (asked._tag !== "Success") throw new Error("not asked");
        ids.push(asked.success.action.actionId);
      }
      const [open, cut] = ids as [string, string];
      // An Approve once of the stopped process, cut between its claim and its record.
      await onStore(world, (store) =>
        store.claimCriticalAction(cut, "approving"),
      );
      // This process started before them: nothing is the stopped one's.
      const none = await critical(world, (actions) => actions.sweep(TARGET, 0));
      expect(none._tag === "Success" && none.success).toEqual({
        withdrawn: [],
        cut: [],
      });
      const swept = await critical(world, (actions) =>
        actions.sweep(TARGET, Date.now() + 1_000),
      );
      expect(swept._tag === "Success" && swept.success).toEqual({
        withdrawn: [open],
        cut: [cut],
      });
      const rows = await onStore(world, (store) =>
        store.criticalActionsForIntent(intentId),
      );
      expect(rows.map((row) => [row.actionId, row.state])).toEqual([
        [open, "withdrawn"],
        [cut, "approved"],
      ]);
      expect(rows[0]?.outcome).toBe(RESTART_WITHDRAWN_OUTCOME);
      expect(rows[1]?.outcome).toContain("uncertain");
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("a session's dock serves its oldest open action, live and on a read alike (fix 2)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const frames: { questionId: string; tag: string }[] = [];
      await world.runtime.runPromise(
        Effect.flatMap(RunNarrations, (narrations) =>
          Effect.forkDetach(
            Stream.runForEach(
              narrations.subscribe({ targetId: TARGET }),
              (frame) =>
                Effect.sync(() => {
                  const detail = (
                    frame as {
                      entry?: {
                        type?: string;
                        detail?: {
                          _tag: string;
                          question?: { questionId: string };
                          questionId?: string;
                        };
                      };
                    }
                  ).entry?.detail;
                  if (detail === undefined) return;
                  if (
                    detail._tag === "question" &&
                    detail.question !== undefined
                  )
                    frames.push({
                      questionId: detail.question.questionId,
                      tag: "asked",
                    });
                  if (detail._tag === "questionSettled")
                    frames.push({
                      questionId: detail.questionId ?? "",
                      tag: "settled",
                    });
                }),
            ),
          ),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const ids: string[] = [];
      for (const operationId of ["two-1", "two-2"]) {
        const asked = await ask(world, {
          session: "gas_one",
          attemptId: started.attemptId,
          operationId,
        });
        if (asked._tag !== "Success") throw new Error("not asked");
        ids.push(asked.success.action.actionId);
      }
      const [first, second] = ids as [string, string];
      const read = await critical(world, (actions) =>
        actions.pendingQuestion({
          targetId: TARGET,
          goalSessionId: "gas_one",
          harnessSessionId: "ses_gas_one",
        }),
      );
      expect(read._tag === "Success" && read.success?.questionId).toBe(first);
      await answer(world, first, READ_ONLY_INSTEAD);
      await until(
        async () => frames.length,
        (count) => count >= 3,
      );
      // Only the oldest docked; the second docked once the first settled.
      expect(frames).toEqual([
        { questionId: first, tag: "asked" },
        { questionId: first, tag: "settled" },
        { questionId: second, tag: "asked" },
      ]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("the stop reason an attempt records holds bit's facts only, and names its action (fix 3, M2)", () => {
    expect(goalAgentStopReason("cra_1abc")).toBe(
      "stopped by the operator at the goal agent's request (action cra_1abc)",
    );
    expect(goalAgentStopAction(goalAgentStopReason("cra_1abc"))).toBe(
      "cra_1abc",
    );
    expect(goalAgentStopAction("too slow")).toBeUndefined();
  });

  /* ── Fix 3 ───────────────────────────────────────────────────────────── */

  /** An answer run from the service's runtime as its own fiber, as a request runs it. */
  const answering = (
    service: Awaited<ReturnType<typeof lasting>>,
    actionId: string,
    choice: string,
  ) =>
    service.runtime.runFork(
      Effect.flatMap(GoalCriticalActions, (actions) =>
        actions.answer({
          targetId: TARGET,
          goalId: "goal-1",
          actionId,
          answers: { [CRITICAL_FIELD_KEY]: [choice] },
        }),
      ),
    );

  const settledEventsFor = async (
    world: World,
    intentId: string,
    actionId: string,
  ) =>
    (await onStore(world, (store) => store.intentEvents(intentId))).filter(
      (event) =>
        event.kind === "intent.critical_action.settled" &&
        JSON.stringify(event.payload).includes(actionId),
    );

  test("the browser leaving mid-Approve (its fiber interrupted while delivery is parked) leaves the action settled once, delivered once, and told (fix 3, M1)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "abort-approve",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      const park = Deferred.makeUnsafe<void>();
      world.fake.knobs.promptParked = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkPrompt = park;
      const request = answering(service, actionId, APPROVE_ONCE);
      await Effect.runPromise(Deferred.await(world.fake.knobs.promptParked));
      // The client goes away: the request's fiber is interrupted between claim and record.
      await Effect.runPromise(Fiber.interrupt(request));
      expect((await actionOf(world, actionId))?.claim).toBe("approving");
      await Effect.runPromise(Deferred.succeed(park, undefined));
      const row = await until(
        () => actionOf(world, actionId),
        (action) => action?.state !== "pending",
      );
      expect([row?.state, row?.outcome]).toEqual(["approved", "delivered"]);
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      expect(
        await onStore(world, (store) =>
          store.attemptGoalMessagesForIntent(intentId),
        ),
      ).toHaveLength(1);
      expect(await settledEventsFor(world, intentId, actionId)).toHaveLength(1);
      await until(
        async () => told.length,
        (count) => count > 0,
      );
      expect(
        told.filter((each) => each.text.includes("They chose Approve once")),
      ).toHaveLength(1);
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  for (const delay of [0, 1, 3]) {
    test(`the browser leaving ${String(delay)} ms into Stop worker leaves the stop recorded once, and told (fix 3, M1)`, async () => {
      told.length = 0;
      const world = newWorld();
      const service = await lasting(world);
      try {
        const intentId = await seed(world, 0);
        await sessions(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
        );
        const asked = await ask(world, {
          session: "gas_one",
          attemptId: started.attemptId,
          operationId: "abort-stop",
          kind: "stop",
        });
        if (asked._tag !== "Success") throw new Error("not asked");
        const actionId = asked.success.action.actionId;
        const request = answering(service, actionId, STOP_WORKER);
        await Bun.sleep(delay);
        await Effect.runPromise(Fiber.interrupt(request));
        const row = await until(
          () => actionOf(world, actionId),
          (action) => action?.state !== "pending",
        );
        expect(row?.state).toBe("approved");
        expect(row?.outcome).toBe("stopped (interrupted)");
        expect(await settledEventsFor(world, intentId, actionId)).toHaveLength(
          1,
        );
        expect((await attemptsOf(world, intentId))[0]?.stop_reason).toBe(
          `stopped by the operator at the goal agent's request (action ${actionId})`,
        );
        await until(
          async () => told.length,
          (count) => count > 0,
        );
        expect(
          told.filter((each) => each.text.includes("They chose Stop worker")),
        ).toHaveLength(1);
      } finally {
        await service.runtime.dispose();
        await world.runtime.dispose();
      }
    });
  }

  test("the service itself stopping mid-delivery leaves no claim behind: approved, uncertain, said why, and told (fix 3, M1)", async () => {
    told.length = 0;
    takes = false;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "scope-close",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      world.fake.knobs.promptParked = Deferred.makeUnsafe<void>();
      world.fake.knobs.parkPrompt = Deferred.makeUnsafe<void>();
      answering(service, actionId, APPROVE_ONCE);
      await Effect.runPromise(Deferred.await(world.fake.knobs.promptParked));
      await service.runtime.dispose();
      const row = await actionOf(world, actionId);
      expect(row?.state).toBe("approved");
      expect(row?.outcome).toContain("uncertain");
      expect(row?.outcome).toContain("could not confirm delivery");
      expect(await settledEventsFor(world, intentId, actionId)).toHaveLength(1);
      expect(
        told.filter((each) => each.text.includes("could not confirm")),
      ).toHaveLength(1);
      // A stopping server loses a queued tell, so it is not counted as told (fix 4, L1):
      // the session's resume note names it.
      expect(
        (
          await onStore(world, (store) =>
            store.criticalActionsUntold("gas_one"),
          )
        ).map((each) => each.actionId),
      ).toContain(actionId);
    } finally {
      takes = true;
      await world.runtime.dispose();
    }
  });

  test("the operator's own stop winning the race is said as theirs, not as the agent's request (fix 3)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "race-own-stop",
        kind: "stop",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      // The operator's own Stop worker records first; the dock's Stop worker follows.
      await onStore(world, (store) =>
        store.recordAttemptStop(started.attemptId, "I stopped it myself"),
      );
      const stopped = await answer(world, actionId, STOP_WORKER);
      expect(stopped._tag).toBe("Success");
      expect((await attemptsOf(world, intentId))[0]?.stop_reason).toBe(
        "I stopped it myself",
      );
      expect((await actionOf(world, actionId))?.outcome).toContain(
        "already stopped by the operator",
      );
      const said = told.at(-1)?.text ?? "";
      expect(said).toContain("they had already stopped");
      expect(said).not.toContain(
        "records it as stopped by the operator at your request",
      );
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("End's count is what its end withdrew, also when an Approve after the end withdrew it (fix 3)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "count-1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      await onStore(world, (store) =>
        store.endGoalSession("gas_one", "operator"),
      );
      // The Approve arrives after the end is recorded: it withdraws the action itself.
      const approved = await answer(
        world,
        asked.success.action.actionId,
        APPROVE_ONCE,
      );
      expect(approved._tag).toBe("Failure");
      const counted = await service.run((actions) =>
        actions.withdrawForSession(TARGET, "gas_one"),
      );
      expect(counted._tag === "Success" && counted.success).toBe(1);
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(0);
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  /* ── Fix 4 ───────────────────────────────────────────────────────────── */

  const viewOf = (world: World, intentId: string) =>
    onStore(world, (store) =>
      Effect.flatMap(store.intent(intentId), (intent) =>
        intentViewsOf(store, intent === undefined ? [] : [intent]),
      ),
    ).then((views) => views[0]);

  test("a delivery that dies after the claim is recorded uncertain, and the answer says so rather than dying (slice 6b, 6a review 5)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "dies-1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      world.fake.knobs.diePrompt = true;
      const approved = await answer(world, actionId, APPROVE_ONCE);
      world.fake.knobs.diePrompt = false;
      // The row reads uncertain, so the notice stands for it.
      const row = await actionOf(world, actionId);
      expect(row?.state).toBe("approved");
      expect(row?.outcome?.startsWith("uncertain")).toBe(true);
      expect(row?.outcome).toContain("the delivery seam broke");
      expect(approved._tag).toBe("Success");
      if (approved._tag === "Success")
        expect(approved.success.notice).toBe(
          "bit could not confirm the message reached Worker 1. It may have. Check the worker before approving it again.",
        );
    } finally {
      await world.runtime.dispose();
    }
  });

  test("an approval whose delivery is uncertain is said to the operator: the answer's notice, the card and the history (fix 4, F1)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "uncertain-1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      // The harness answers the delivery with an error: it may have taken the message.
      world.fake.refuseSteers(true);
      const approved = await answer(world, actionId, APPROVE_ONCE);
      world.fake.refuseSteers(false);
      expect(approved._tag).toBe("Success");
      if (approved._tag === "Success")
        expect(approved.success.notice).toBe(
          "bit could not confirm the message reached Worker 1. It may have. Check the worker before approving it again.",
        );
      const row = await actionOf(world, actionId);
      expect(row?.state).toBe("approved");
      expect(row?.outcome?.startsWith("uncertain")).toBe(true);
      const view = await viewOf(world, intentId);
      // On the card: the request stays, with its outcome (no message row says it was sent).
      const request = view?.attemptList[0]?.criticalRequests.find(
        (each) => each.actionId === actionId,
      );
      expect(request?.state).toBe("approved");
      expect(request?.outcome?.startsWith("uncertain")).toBe(true);
      // In the history: never a bare "Approved".
      const lines = view?.history.map((line) => line.text) ?? [];
      expect(
        lines.filter((line) => line.includes("delivery uncertain")),
      ).toHaveLength(1);
      expect(lines).not.toContain(
        "Approved the goal agent's critical message to Worker 1, once.",
      );
    } finally {
      await world.runtime.dispose();
    }
  });

  test('a withdrawn action\'s history line says "withdrawn" once (goal port P7, live)', async () => {
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "once-1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      await onStore(world, (store) =>
        store.endGoalSession("gas_one", "operator"),
      );
      await service.run((actions) =>
        actions.withdrawForSession(TARGET, "gas_one"),
      );
      const view = await viewOf(world, intentId);
      const line = view?.history
        .map((each) => each.text)
        .find((text) => text.includes("was withdrawn"));
      expect(line).toBe(
        "The goal agent's critical message to Worker 1 was withdrawn (the operator ended this goal-agent session before answering; nothing was sent or stopped).",
      );
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("an action settled while its session was not held stays untold until a resume names it (fix 4, L1)", async () => {
    told.length = 0;
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const kept = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "told-1",
      });
      const dormant = await ask(world, {
        session: "gas_two",
        attemptId: started.attemptId,
        operationId: "untold-1",
      });
      if (kept._tag !== "Success" || dormant._tag !== "Success")
        throw new Error("not asked");
      await answer(world, kept.success.action.actionId, DENY);
      held.delete("gas_two");
      try {
        await answer(world, dormant.success.action.actionId, DENY);
      } finally {
        held.add("gas_two");
      }
      expect(
        (
          await onStore(world, (store) =>
            store.criticalActionsUntold("gas_one"),
          )
        ).map((row) => row.actionId),
      ).toEqual([]);
      expect(
        (
          await onStore(world, (store) =>
            store.criticalActionsUntold("gas_two"),
          )
        ).map((row) => row.actionId),
      ).toEqual([dormant.success.action.actionId]);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("Approve once is answered when the worker has the message, not when the goal agent is told: a hung goal-agent session is told in the background, and told only once it takes the answer (goal port P8, P7 review L1)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    const hang = Effect.runSync(Deferred.make<void>());
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "hung-tell-1",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const actionId = asked.success.action.actionId;
      hangSends = hang;
      // The goal agent's send never returns while the hang holds; the answer still does.
      const approved = await Promise.race([
        service.run((actions) =>
          actions.answer({
            targetId: TARGET,
            goalId: "goal-1",
            actionId,
            answers: { [CRITICAL_FIELD_KEY]: [APPROVE_ONCE] },
          }),
        ),
        new Promise<"hung">((resolve) =>
          setTimeout(() => resolve("hung"), 2_000),
        ),
      ]);
      expect(approved !== "hung" && approved._tag).toBe("Success");
      // The worker has it and the row says so, before the goal agent is told.
      expect(workerPrompts(world, started.harnessSessionId)).toHaveLength(1);
      expect((await actionOf(world, actionId))?.state).toBe("approved");
      expect((await actionOf(world, actionId))?.outcome).toBe("delivered");
      // The tell is on its way (the send started) but not taken: untold.
      await until(
        async () => told.at(-1)?.text ?? "",
        (text) => text.includes('kind="critical-action-answer"'),
      );
      expect(
        (
          await onStore(world, (store) =>
            store.criticalActionsUntold("gas_one"),
          )
        ).map((row) => row.actionId),
      ).toEqual([actionId]);
      // The session takes it: told, by the background send.
      await Effect.runPromise(Deferred.succeed(hang, undefined));
      await until(
        () => onStore(world, (store) => store.criticalActionsUntold("gas_one")),
        (rows) => rows.length === 0,
      );
    } finally {
      hangSends = undefined;
      await Effect.runPromise(Deferred.succeed(hang, undefined));
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("a repeated End withdraws nothing and says 0; an agent-requested stop reads as the operator's, with the reason on its own (fix 4, L3 L5)", async () => {
    told.length = 0;
    const world = newWorld();
    const service = await lasting(world);
    try {
      const intentId = await seed(world, 0);
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const asked = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "end-twice",
      });
      if (asked._tag !== "Success") throw new Error("not asked");
      const first = Date.now();
      await onStore(world, (store) =>
        store.endGoalSession("gas_one", "operator"),
      );
      const once = await service.run((actions) =>
        actions.withdrawForSession(TARGET, "gas_one", first),
      );
      expect(once._tag === "Success" && once.success).toBe(1);
      await Bun.sleep(5);
      const again = await service.run((actions) =>
        actions.withdrawForSession(TARGET, "gas_one", Date.now()),
      );
      expect(again._tag === "Success" && again.success).toBe(0);

      const stop = await ask(world, {
        session: "gas_two",
        attemptId: started.attemptId,
        operationId: "card-stop",
        kind: "stop",
      });
      if (stop._tag !== "Success") throw new Error("not asked");
      await answer(world, stop.success.action.actionId, STOP_WORKER);
      const card = (await viewOf(world, intentId))?.attemptList[0]?.stop;
      expect(card?.reason).toBeNull();
      expect(card?.atGoalAgentRequest).toBe(true);
      expect(card?.goalAgentReason).toBe("it writes to another account's data");
    } finally {
      await service.runtime.dispose();
      await world.runtime.dispose();
    }
  });

  test("the chain-stopped history line says a goal-agent stop without its action id (fix 4, L5)", () => {
    const line = historyLine(
      {
        kind: "intent.chain.paused",
        payload: {
          why: "stopped by the operator",
          status: "interrupted",
          stopReason: goalAgentStopReason("cra_1abc"),
        },
        recordedAt: 1,
        callerScope: null,
      },
      () => null,
    );
    expect(line?.text).toContain(
      "stopped by the operator at the goal agent's request.",
    );
    expect(line?.text).not.toContain("cra_");
  });

  test("an attempt of another goal, or one not running, is refused in words: nothing is asked", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      await seed(world, 0, "goal-2");
      await sessions(world);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const crossed = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "x-1",
        goalId: "goal-2",
      });
      expect(crossed._tag).toBe("Failure");
      if (crossed._tag === "Failure")
        expect((crossed.failure as CriticalActionRefused).reason).toBe(
          "other_goal",
        );
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      const settled = await ask(world, {
        session: "gas_one",
        attemptId: started.attemptId,
        operationId: "x-2",
      });
      expect(settled._tag).toBe("Failure");
      if (settled._tag === "Failure")
        expect((settled.failure as CriticalActionRefused).reason).toBe(
          "not_running",
        );
      expect(
        await onStore(world, (store) =>
          store.pendingCriticalActions({ goalId: "goal-1" }),
        ),
      ).toEqual([]);
    } finally {
      await world.runtime.dispose();
    }
  });
});

describe("the operator's message to a running worker (bug-forge C3, A12 W2)", () => {
  const WORDS =
    "C3-OPERATOR-WORDS: try PATCH /api/v2/invoices/inv_8812/memo first.";

  test("goes into the running attempt's session on top of its step, as a live bubble, and is stored nowhere — not in the database, not in a log line", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      // The live stream, from now on.
      const live = world.runtime.runPromise(
        Effect.flatMap(RunNarrations, (narrations) =>
          Stream.runHead(
            Stream.filter(
              narrations.subscribe({ attemptId: started.attemptId }),
              (item) => item.entry.detail._tag === "sent",
            ),
          ),
        ),
      );
      await Bun.sleep(20);
      let sent: Awaited<ReturnType<typeof messageWorker>> | undefined;
      const printed = await printedWhile(async () => {
        sent = await messageWorker(world, started.attemptId, WORDS);
      });
      expect(sent?._tag).toBe("Success");
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      const delivered = prompts.at(-1);
      expect(splitKind(delivered?.text ?? "")).toBe("operator-message");
      expect(delivered?.text.endsWith(`\n\n${WORDS}`)).toBe(true);
      expect(delivered?.delivery).toMatchObject({
        _tag: "steer",
        urgency: "preemptive",
      });
      const bubble = await live;
      expect(bubble._tag === "Some" && bubble.value.entry.detail).toMatchObject(
        {
          _tag: "sent",
          sender: "operator",
          text: WORDS,
        },
      );
      // The worker keeps its claim: the intent is still its, and it runs on.
      expect((await intentOf(world, intentId))?.status).toBe("claimed");
      await observe(world, started.attemptId, "inconclusive");
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      // Nothing of the words was written anywhere bit keeps things, or printed — though
      // the send itself was logged, so the capture did see the log lines.
      expect(printed).toContain("the operator messaged a worker attempt");
      expect(printed).not.toContain("C3-OPERATOR-WORDS");
      await world.runtime.dispose();
      const base = world.base;
      const files = ["hunt.sqlite", "hunt.sqlite-wal", "hunt.sqlite-shm"]
        .map((name) => join(base, "fleet", "targets", TARGET, name))
        .filter((path) => existsSync(path));
      expect(files.length).toBeGreaterThan(0);
      for (const path of files)
        expect(readFileSync(path).includes("C3-OPERATOR-WORDS")).toBe(false);
      const control = join(base, "fleet");
      for (const name of readdirSync(control).filter((each) =>
        each.includes("sqlite"),
      ))
        expect(
          readFileSync(join(control, name)).includes("C3-OPERATOR-WORDS"),
        ).toBe(false);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("is held in memory until its harness takes it, so a reload still shows it; held nowhere else, and emptied once the transcript has it or the run ends (bug-forge C3 fix 2, L1)", async () => {
    const world = newWorld();
    const held = (attemptId: string, written: readonly string[] = []) =>
      world.run(
        Effect.flatMap(RunSupervisor, (s) =>
          s.untakenMessages({
            targetId: TARGET,
            attemptId,
            written: new Set(written),
          }),
        ),
      );
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      await Bun.sleep(30);
      const printed = await printedWhile(async () => {
        expect(
          (await messageWorker(world, started.attemptId, WORDS))._tag,
        ).toBe("Success");
        expect(
          (await messageWorker(world, started.attemptId, `${WORDS} (2)`))._tag,
        ).toBe("Success");
      });
      const first = await held(started.attemptId);
      expect(first.map((message) => message.text)).toEqual([
        WORDS,
        `${WORDS} (2)`,
      ]);
      const [one, two] = first;
      // Another target's view of it holds nothing.
      expect(
        await world.run(
          Effect.flatMap(RunSupervisor, (s) =>
            s.untakenMessages({
              targetId: "another-target",
              attemptId: started.attemptId,
              written: new Set(),
            }),
          ),
        ),
      ).toEqual([]);
      // The harness takes the first: still shown until its transcript holds it.
      await narrate(world, started.harnessSessionId, {
        _tag: "taken",
        messageIds: [one?.messageId ?? ""],
      });
      await Bun.sleep(30);
      expect((await held(started.attemptId)).length).toBe(2);
      // A replay whose transcript holds it drops it, for good.
      expect(
        (await held(started.attemptId, [one?.messageId ?? ""])).map(
          (message) => message.messageId,
        ),
      ).toEqual([two?.messageId ?? "none"]);
      expect(
        (await held(started.attemptId)).map((message) => message.messageId),
      ).toEqual([two?.messageId ?? "none"]);
      // The run ends with the second never taken: the hold is emptied with it.
      await endIt(world, started.attemptId, {
        verdict: "inconclusive",
        handoffSummary: SUMMARY,
      });
      await release(world, started.harnessSessionId);
      await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status !== "claimed",
      );
      await until(
        () => stillHeld(world, started.attemptId),
        (still) => !still,
      );
      expect(await held(started.attemptId)).toEqual([]);
      // Never stored: no log line, no database byte.
      expect(printed).not.toContain("C3-OPERATOR-WORDS");
      await world.runtime.dispose();
      const files = ["hunt.sqlite", "hunt.sqlite-wal", "hunt.sqlite-shm"]
        .map((name) => join(world.base, "fleet", "targets", TARGET, name))
        .filter((path) => existsSync(path));
      expect(files.length).toBeGreaterThan(0);
      for (const path of files)
        expect(readFileSync(path).includes("C3-OPERATOR-WORDS")).toBe(false);
    } finally {
      await world.runtime.dispose();
    }
  });

  test("is refused, sending nothing, for a finished attempt, one of another target, and one winding down", async () => {
    const world = newWorld();
    try {
      const intentId = await seed(world, 0);
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
      );
      const before = world.fake.session(started.harnessSessionId).prompts
        .length;
      // Another target names it: nothing runs under it there.
      const elsewhere = await messageWorker(
        world,
        started.attemptId,
        WORDS,
        "other-target",
      );
      expect(
        elsewhere._tag === "Failure" ? elsewhere.failure.reason : "sent",
      ).toBe("not_running");
      // Winding down: its goal's Pause reached it.
      await pauseGoal(world);
      await askWindDown(world, started.attemptId);
      const winding = await messageWorker(world, started.attemptId, WORDS);
      expect(winding._tag === "Failure" ? winding.failure.reason : "sent").toBe(
        "winding_down",
      );
      // Finished: nothing runs under it any more.
      await release(world, started.harnessSessionId);
      await until(
        () => attemptsOf(world, intentId),
        (rows) => rows[0]?.status !== "running",
      );
      await until(
        () => world.run(Effect.flatMap(RunSupervisor, (s) => s.running)),
        (running) => running.length === 0,
      );
      const finished = await messageWorker(world, started.attemptId, WORDS);
      expect(
        finished._tag === "Failure" ? finished.failure.reason : "sent",
      ).toBe("not_running");
      const prompts = world.fake.session(started.harnessSessionId).prompts;
      // Only the wind-down request went in after the opening.
      expect(prompts.length).toBe(before + 1);
      expect(prompts.some((prompt) => prompt.text.includes(WORDS))).toBe(false);
    } finally {
      await world.runtime.dispose();
    }
  });
});
