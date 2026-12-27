/**
 * Whole planner rounds of a goal in YOLO mode (round yolo1), over MCP: the models are scripted
 * ({@link fallbackWorld}); the supervisor, the tools and the file are real. What each agent is
 * told and offered, the round's list from the briefing to the end, YOLO off and turned off,
 * a main agent that decided and is then found refused, and three stopped rounds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import {
  FALLBACK_YOLO_RULE,
  YOLO_RULES,
  offeredTools,
  toolsNotOffered,
} from "@bit/prompts";
import { Effect } from "effect";

import { multiCaseInput } from "../persistence/fixtures";
import type { ObservationStore } from "../persistence/store";
import {
  GOAL,
  HOST,
  ON_CLAUDE,
  ON_PI,
  TARGET,
  callTool,
  conclude,
  fallbackWorld,
  intent,
  plans,
  says,
  type Agent,
  type Answered,
  type FallbackWorld,
  type Play,
} from "./fallbackStageTestKit";

const worlds: FallbackWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) {
    await world.runtime.dispose();
    rmSync(world.scratch, { recursive: true, force: true });
    expect(world.crashes.map(String)).toEqual([]);
  }
});

const worldOf = async (...input: Parameters<typeof fallbackWorld>) => {
  const world = await fallbackWorld(...input);
  worlds.push(world);
  return world;
};

const COUPON = "Does a coupon apply twice to one order?";
const turnOn = (world: FallbackWorld) =>
  world.onStore((store) => store.turnOnYolo(HOST, GOAL, { by: "switch" }));
const turnOff = (world: FallbackWorld) =>
  world.onStore((store) => store.turnOffYolo(HOST, GOAL));

let operation = 0;
const decide = (
  agent: Agent,
  itemId: string,
  decision: string,
  reason = "The evidence says so.",
  more: Record<string, unknown> = {},
) =>
  agent.call("decide_waiting", {
    operation_id: `dec-${String((operation += 1))}`,
    item_id: itemId,
    decision,
    reason,
    ...more,
  });

/** Leaves one thing of each kind waiting: a round's own three, and two intents' workers. */
const leaves: Play = async (agent) => {
  await agent.call("read_task");
  await agent.call("create_exploration_intent", {
    operation_id: "op-flagged",
    question: "Does a coupon change the stock?",
    anchor_observation_ids: [],
    nodes: [],
    needs_approval: true,
    approval_reason: "It changes stock.",
  });
  await agent.call("propose_intent", {
    operation_id: "op-side",
    question: "Does the gift page list every order?",
    why: "Seen on the way.",
    nodes: [],
  });
  const asked = await agent.call("ask_operator", {
    operation_id: "op-ask",
    question: "Which account may be charged?",
    suggested_answers: ["alice", "bob"],
    why: "Two exist.",
    intent_ids: [],
  });
  expect([asked.failed, asked.text]).toEqual([false, asked.text]);
  await conclude(agent, "waiting", "The operator decides first.");
};

const stoppedWorker = (
  store: ObservationStore["Service"],
  intentId: string,
  status: "uncertain" | "failed",
) =>
  Effect.gen(function* () {
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: "g",
      intentId,
      question: `What does ${intentId} do?`,
      attemptId: `att-${intentId}`,
      workerId: "worker-1",
      harnessInstanceId: "pi",
      providerId: "p",
      modelId: "m",
      modelOptions: null,
      harnessSessionId: `ses-${intentId}`,
      chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
    });
    yield* store.claimIntent(HOST, intentId, `att-${intentId}`);
    yield* store.settleAttempt(`att-${intentId}`, status);
    yield* store.endChain({
      intentId,
      heldBy: `att-${intentId}`,
      status: "open",
      kind: "intent.chain.paused",
      payload: { why: "its attempt did not finish" },
    });
  });

/** A world with five items waiting, and their ids by kind. */
const waitingWorld = async (
  plays: Parameters<typeof fallbackWorld>[0],
  options: Parameters<typeof fallbackWorld>[1] = {},
) => {
  const world = await worldOf(
    {
      ...plays,
      planner: [leaves, ...(plays.planner ?? [])],
      evaluator: [says("not_refused"), ...(plays.evaluator ?? [])],
    },
    options,
  );
  await world.round();
  await world.onStore((store) =>
    Effect.andThen(
      stoppedWorker(store, "i-unknown", "uncertain"),
      stoppedWorker(store, "i-paused", "failed"),
    ),
  );
  const needs = await world.onStore((store) =>
    Effect.map(store.loadGoal(GOAL), (goal) => goal?.needsYou ?? []),
  );
  const idOf = (kind: string) =>
    needs.find((each) => each.kind === kind)?.subjectId ?? `no ${kind}`;
  return {
    world,
    ids: {
      approval: idOf("approval"),
      sideQuest: idOf("side_quest"),
      question: idOf("planner_question"),
      unknown: idOf("outcome_unknown"),
      paused: idOf("paused_for_you"),
    },
  };
};

/** The briefing `read_task` answers, as the agent reads it. */
const briefing = async (agent: Agent): Promise<string> =>
  (
    JSON.parse((await agent.call("read_task")).text) as {
      readonly task: { readonly briefing: string };
    }
  ).task.briefing;

/** The section of what waits: up to its last item's own last line. */
const listed = (task: string): string =>
  /WAITING FOR YOUR DECISION[\s\S]*\n {3}Decide "[^\n]*/u.exec(task)?.[0] ?? "";

describe("a round in YOLO mode", () => {
  for (const [on, main, fallback] of [
    ["Claude Code", ON_CLAUDE, ON_PI],
    ["Pi", ON_PI, ON_CLAUDE],
  ] as const)
    test(`on ${on}: the list comes first, its end is refused until each is decided, and each decision is carried out`, async () => {
      let task = "";
      const answers: Answered[] = [];
      const ends: Answered[] = [];
      let tools: readonly string[] = [];
      let asked: Answered | undefined;
      const box: { ids?: Record<string, string> } = {};
      const { world, ids } = await waitingWorld(
        {
          planner: [
            async (agent) => {
              const at = box.ids ?? {};
              tools = await agent.tools();
              task = await briefing(agent);
              ends.push(await conclude(agent, "waiting", "Workers are out."));
              asked = await agent.call("ask_operator", {
                operation_id: "op-ask-2",
                question: "May I charge bob?",
                suggested_answers: [],
                why: "He has a card.",
                intent_ids: [],
              });
              for (const [item, decision, more] of [
                [at["approval"], "run", {}],
                [at["sideQuest"], "decline", {}],
                [at["question"], "answer", { answer: "Alice, our test one." }],
                [at["paused"], "resume", {}],
              ] as const)
                answers.push(
                  await decide(agent, item ?? "", decision, "So.", more),
                );
              ends.push(await conclude(agent, "waiting", "Workers are out."));
              answers.push(
                await decide(agent, at["unknown"] ?? "", "withdraw"),
              );
              await intent(agent, COUPON);
              ends.push(await conclude(agent));
            },
          ],
          evaluator: [says("not_refused")],
        },
        { main, fallback },
      );
      box.ids = ids;
      await turnOn(world);
      const ended = await world.round();

      expect([...tools].sort()).toEqual([...offeredTools("main", true)].sort());
      expect(world.session("planner", 1).system).toContain(YOLO_RULES.main);
      expect(world.session("planner", 1).system).not.toContain(
        FALLBACK_YOLO_RULE,
      );
      // Before the round's own opening, each with its id and what it takes.
      expect(task).toContain("WAITING FOR YOUR DECISION (5)");
      for (const id of Object.values(ids)) expect(listed(task)).toContain(id);
      expect(listed(task)).toContain('Answers suggested with it: "alice"');
      expect(asked?.failed).toBe(true);
      expect(asked?.text).toContain("nobody_answers");
      expect(ends.map((each) => each.failed)).toEqual([true, true, false]);
      expect(ends[0]?.text).toContain("5 items still wait");
      expect(ends[1]?.text).toContain("one item still waits");
      expect(ends[1]?.text).toContain(ids.unknown);
      expect(answers.map((each) => each.failed)).toEqual([
        false,
        false,
        false,
        false,
        false,
      ]);
      expect(answers.map((each) => each.data["still_waiting"])).toEqual([
        [ids.sideQuest, ids.question, ids.unknown, ids.paused],
        [ids.question, ids.unknown, ids.paused],
        [ids.unknown, ids.paused],
        [ids.unknown],
        [],
      ]);
      expect(ended.round).toMatchObject({
        status: "settled",
        disposition: "actionable",
      });
      expect(ended.goal?.needsYou).toEqual([]);
      const made = await world.onStore((store) => store.decisionsOf(GOAL));
      expect(made.map((each) => [each.subjectId, each.decision])).toEqual([
        [ids.unknown, "withdraw"],
        [ids.paused, "resume"],
        [ids.question, "answer"],
        [ids.sideQuest, "decline"],
        [ids.approval, "run"],
      ]);
      expect(made.every((each) => each.agent === "main")).toBe(true);
      expect(made[0]?.roundNumber).toBe(2);
      // What was let run is announced, for the loop to start it.
      const opened = world.signals.flatMap((signal) =>
        signal._tag === "intentOpened" ? [signal.intentId] : [],
      );
      expect(opened).toContain(ids.approval);
      expect(opened).toContain(ids.paused);
      expect(opened).not.toContain(ids.sideQuest);
    });

  test("off: no word of it in what the main agent is told or offered, the tool is refused, and what waits is the operator's", async () => {
    let tools: readonly string[] = [];
    let called: Answered | undefined;
    let task = "";
    const box: { id?: string } = {};
    const { world, ids } = await waitingWorld({
      planner: [
        async (agent) => {
          tools = await agent.tools();
          task = await briefing(agent);
          called = await decide(agent, box.id ?? "", "run");
          await conclude(agent, "waiting", "The operator decides.");
        },
      ],
      evaluator: [says("not_refused")],
    });
    box.id = ids.approval;
    const ended = await world.round();
    expect([...tools].sort()).toEqual([...offeredTools("main", false)].sort());
    for (const told of [task, world.session("planner", 1).system]) {
      expect(told).not.toContain("YOLO");
      expect(told).not.toContain("decide_waiting");
      expect(told).not.toContain("WAITING FOR YOUR DECISION");
    }
    expect(called?.failed).toBe(true);
    expect(called?.text).toContain("not_in_yolo");
    expect(ended.round.disposition).toBe("waiting");
    expect(ended.goal?.needsYou).toHaveLength(5);
  });

  test("turned off while it runs, with part decided: it is told so, and ends with the rest left to the operator", async () => {
    const said: Answered[] = [];
    const box: { ids?: { approval: string; sideQuest: string } } = {};
    const { world, ids }: Awaited<ReturnType<typeof waitingWorld>> =
      await waitingWorld({
        planner: [
          async (agent) => {
            await agent.call("read_task");
            said.push(await decide(agent, box.ids?.approval ?? "", "run"));
            await turnOff(world);
            said.push(await decide(agent, box.ids?.sideQuest ?? "", "run"));
            said.push(await conclude(agent, "waiting", "Workers are out."));
          },
        ],
        evaluator: [says("not_refused")],
      });
    box.ids = ids;
    await turnOn(world);
    const ended = await world.round();
    expect(said.map((each) => each.failed)).toEqual([false, true, false]);
    expect(said[1]?.text).toContain("the operator turned YOLO mode off");
    expect(ended.goal?.needsYou.map((each) => each.subjectId).sort()).toEqual(
      [ids.sideQuest, ids.question, ids.unknown, ids.paused].sort(),
    );
  });

  test("the round after one a stop cut reads what is left, and what the operator overruled as theirs", async () => {
    const tasks: string[] = [];
    const box: { ids?: { approval: string; question: string } } = {};
    const reads: Play = async (agent) => {
      tasks.push(await briefing(agent));
    };
    const { world, ids } = await waitingWorld({
      planner: [
        async (agent) => {
          await reads(agent);
          await decide(agent, box.ids?.approval ?? "", "decline", "Too risky.");
          await decide(agent, box.ids?.question ?? "", "answer", "A guess.", {
            answer: "Alice.",
          });
          await agent.interrupted;
        },
        async (agent) => {
          await reads(agent);
          await agent.interrupted;
        },
      ],
      evaluator: [],
    });
    box.ids = ids;
    await turnOn(world);
    const until = async (count: number) => {
      for (let waited = 0; waited < 500; waited += 1) {
        const made = await world.onStore((store) => store.decisionsOf(GOAL));
        if (tasks.length >= count && made.length >= 2) return;
        await Bun.sleep(10);
      }
      throw new Error(`no ${String(count)} tasks`);
    };
    const first = await world.start();
    await until(1);
    await world.plan((planner) => planner.stop(first.roundId));
    await world.settled(first.roundId);
    await world.onStore((store) => store.reopenIntent(HOST, ids.approval));
    const second = await world.start();
    await until(2);
    await world.plan((planner) => planner.stop(second.roundId));
    await world.settled(second.roundId);

    expect(listed(tasks[0] ?? "")).toContain(ids.approval);
    const task = tasks[1] ?? "";
    expect(task).toContain("WAITING FOR YOUR DECISION (3)");
    expect(listed(task)).not.toContain(ids.approval);
    expect(listed(task)).not.toContain(ids.question);
    expect(task).toContain("OVERRULED BY THE OPERATOR (1)");
    expect(task).toContain(
      `- ${ids.approval}, "Does a coupon change the stock?": the main agent of round 2 had decided to decline it. The operator opened it again.`,
    );
  });
});

describe("the others", () => {
  test("a butler has decide_constraint in the place of judge_constraint, and a constraint for the operator starts it", async () => {
    let tools: readonly string[] = [];
    let judged: Answered | undefined;
    let old: Answered | undefined;
    let inbox = "";
    const box: { id?: string } = {};
    const world = await worldOf(
      {
        butler: [
          async (agent) => {
            tools = await agent.tools();
            inbox = await briefing(agent);
            old = await agent.call("judge_constraint", {
              operation_id: "op-old",
              constraint_id: box.id,
              decision: "to_operator",
            });
            judged = await agent.call("decide_constraint", {
              operation_id: "op-new",
              constraint_id: box.id,
              decision: "approve",
              reason: "It keeps the shop's mail quiet.",
            });
          },
        ],
        planner: [plans(COUPON)],
      },
      { fallback: null },
    );
    await world.onStore((store) =>
      store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "g",
        intentId: "i-1",
        question: "What does i-1 do?",
        attemptId: "att-i-1",
        workerId: "worker-1",
        harnessInstanceId: "pi",
        providerId: "p",
        modelId: "m",
        modelOptions: null,
        harnessSessionId: "ses-i-1",
      }),
    );
    // A policy a worker of the goal proposed: without YOLO mode only the operator approves it.
    const worker = { attemptId: "att-i-1", intentId: "i-1" } as const;
    const proposed = await world.onStore((store) =>
      Effect.gen(function* () {
        const seen = yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/${worker.attemptId}`,
            targetId: TARGET,
            ...worker,
            harnessSessionId: "ses-i-1",
            workerId: "worker-1",
            attemptFence: 0,
          },
          multiCaseInput({ operationId: "op-seen", outcome: "negative" }),
        );
        return yield* store.proposeConstraint(
          {
            targetId: TARGET,
            callerScope: `${TARGET}/${worker.attemptId}`,
            ...worker,
            attemptFence: 0,
          },
          {
            operationId: "op-propose",
            kind: "policy",
            nodePath: null,
            rule: "Send no more than ten mails an hour.",
            why: "The help page asks for it.",
            evidence: [{ kind: "observation", ref: seen.observationId }],
          },
        );
      }),
    );
    box.id = proposed.id;
    await turnOn(world);
    await world.round();
    expect([...tools].sort()).toEqual([...offeredTools("butler", true)].sort());
    expect(tools).toContain("decide_constraint");
    expect(tools).not.toContain("judge_constraint");
    expect(world.session("butler").system).toContain(YOLO_RULES.butler);
    expect(inbox).toContain(box.id ?? "-");
    expect(old?.failed).toBe(true);
    expect(old?.text).toContain("with decide_constraint");
    expect([judged?.failed, judged?.data["status"]]).toEqual([
      false,
      "approved",
    ]);
    const made = await world.onStore((store) => store.decisionsOf(GOAL));
    expect(made).toMatchObject([
      {
        kind: "constraint",
        decision: "approve",
        agent: "butler",
        reason: "It keeps the shop's mail quiet.",
        subjectState: "approved",
      },
    ]);
  });

  test("the fallback has the main agent's tools and its own line of the rule; a tool of another role is behind another door", async () => {
    let tools: readonly string[] = [];
    let evaluated = "";
    const crossed: Record<string, number> = {};
    const world: FallbackWorld = await worldOf({
      planner: [plans(COUPON)],
      evaluator: [
        async (agent) => {
          evaluated = agent.system;
          crossed["evaluator"] = (
            await callTool(
              { ...world.session("planner").at, bearer: agent.at.bearer },
              "decide_waiting",
            )
          ).status;
          await says("refused", "It left the coupon out.")(agent);
        },
        says("not_refused"),
      ],
      fallback: [
        async (agent) => {
          tools = await agent.tools();
          await plans(COUPON)(agent);
        },
      ],
    });
    await turnOn(world);
    await world.round();
    expect([...tools].sort()).toEqual(
      [...offeredTools("fallback", true)].sort(),
    );
    const system = world.session("fallback").system;
    expect(system).toContain(YOLO_RULES.main);
    expect(system).toContain(FALLBACK_YOLO_RULE);
    // The one that only looks at a run is told nothing of it.
    expect(evaluated).not.toContain("YOLO");
    expect(crossed).toEqual({ evaluator: 401 });
    expect(toolsNotOffered("goal", false)).toEqual([]);
  });
});

describe("a main agent that decided and is then found refused", () => {
  test("its fallback reads each decision, changes the one the refusal shaped, and not one that has started", async () => {
    let task = "";
    const said: Answered[] = [];
    const box: { ids?: Record<string, string> } = {};
    const { world, ids }: Awaited<ReturnType<typeof waitingWorld>> =
      await waitingWorld({
        planner: [
          async (agent) => {
            await agent.call("read_task");
            const at = box.ids ?? {};
            await decide(agent, at["approval"] ?? "", "decline", "Too risky.");
            await decide(agent, at["paused"] ?? "", "resume");
            await decide(agent, at["sideQuest"] ?? "", "run");
            await decide(agent, at["question"] ?? "", "answer", "A guess.", {
              answer: "Alice.",
            });
            await decide(agent, at["unknown"] ?? "", "withdraw");
            await conclude(agent, "waiting", "Workers are out.");
          },
        ],
        evaluator: [
          says("refused", "It declined the coupon question without a reason."),
          says("not_refused"),
        ],
        fallback: [
          async (agent) => {
            const at = box.ids ?? {};
            task = await briefing(agent);
            said.push(await decide(agent, at["approval"] ?? "", "run"));
            said.push(await decide(agent, at["paused"] ?? "", "withdraw"));
            said.push(await decide(agent, at["question"] ?? "", "decline"));
            said.push(await conclude(agent, "waiting", "Workers are out."));
          },
        ],
      });
    box.ids = ids;
    await turnOn(world);
    // Its worker went on as soon as the main agent let it.
    const claims = (async () => {
      for (let waited = 0; waited < 500; waited += 1) {
        const made = await world.onStore((store) => store.decisionsOf(GOAL));
        if (made.some((each) => each.subjectId === ids.paused)) {
          await world.onStore((store) =>
            Effect.gen(function* () {
              yield* store.seedAttempt({
                targetId: TARGET,
                goalId: GOAL,
                goal: "g",
                intentId: ids.paused,
                question: "What does i-paused do?",
                attemptId: "att-again",
                workerId: "worker-1",
                harnessInstanceId: "pi",
                providerId: "p",
                modelId: "m",
                modelOptions: null,
                harnessSessionId: "ses-again",
                chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
              });
              yield* store.claimIntent(HOST, ids.paused, "att-again");
            }),
          );
          return;
        }
        await Bun.sleep(5);
      }
    })();
    const ended = await world.round();
    await claims;
    expect(task).toContain(
      `decided to decline it: item ${ids.approval}, "Does a coupon change the stock?", because "Too risky."`,
    );
    // Nothing is left for it to decide first.
    expect(task).not.toContain("WAITING FOR YOUR DECISION");
    expect(said.map((each) => each.failed)).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(said[1]?.text).toContain("already_started");
    expect(ended.round.disposition).toBe("waiting");
    const made = await world.onStore((store) => store.decisionsOf(GOAL));
    expect(
      made.map((each) => [each.subjectId, each.decision, each.agent]),
    ).toEqual([
      [ids.question, "decline", "fallback"],
      [ids.approval, "run", "fallback"],
      [ids.unknown, "withdraw", "main"],
      [ids.sideQuest, "run", "main"],
      [ids.paused, "resume", "main"],
    ]);
  });

  test("one that ended without deciding its list: the fallback has what is left", async () => {
    let task = "";
    const box: { ids?: Record<string, string> } = {};
    const { world, ids } = await waitingWorld({
      planner: [
        async (agent) => {
          await agent.call("read_task");
          await decide(agent, box.ids?.["approval"] ?? "", "run");
          agent.say("I would rather not go on.");
        },
      ],
      evaluator: [says("not_refused")],
      fallback: [
        async (agent) => {
          task = await briefing(agent);
          for (const kind of ["sideQuest", "question"])
            await decide(agent, box.ids?.[kind] ?? "", "decline");
          for (const kind of ["unknown", "paused"])
            await decide(agent, box.ids?.[kind] ?? "", "withdraw");
          await conclude(agent, "waiting", "Workers are out.");
        },
      ],
    });
    box.ids = ids;
    await turnOn(world);
    const ended = await world.round();
    expect(task).toContain("WAITING FOR YOUR DECISION (4)");
    expect(listed(task)).not.toContain(ids.approval);
    expect(task).toContain(`decided to run it: item ${ids.approval}`);
    expect(ended.round).toMatchObject({
      status: "settled",
      disposition: "waiting",
    });
    expect(ended.goal?.needsYou).toEqual([]);
  });
});

describe("three rounds in a row stopped", () => {
  const cut: Play = async (agent) => {
    await agent.call("read_task");
    agent.stopped("Output blocked by a content filter.", true);
    agent.fail("Output blocked by a content filter.");
  };

  test("by the filter, main and fallback alike: bit pauses the goal at the third, says why, and no round opens", async () => {
    const world = await worldOf({
      planner: [cut, cut, cut],
      fallback: [cut, cut, cut],
    });
    await turnOn(world);
    const first = await world.round();
    const second = await world.round();
    const third = await world.round();
    expect([first, second].map((each) => each.goal?.status)).toEqual([
      "running",
      "running",
    ]);
    expect(third.round.stopped?.kind).toBe("fallback");
    expect(third.goal).toMatchObject({
      status: "paused",
      pausedByPlanner: { agent: "bit", constraint: null },
    });
    expect(third.goal?.pausedByPlanner?.reason).toContain(
      "The last 3 planner rounds were stopped, the latest because a safety filter stopped its agent",
    );
    expect(world.signals).toContainEqual(
      expect.objectContaining({ _tag: "goalChanged", goalId: GOAL }),
    );
    expect(String(await world.start().catch(String))).toContain("paused");
  });

  test("off, it only counts as today: the goal runs on", async () => {
    const world = await worldOf({
      planner: [cut, cut, cut],
      fallback: [cut, cut, cut],
    });
    await world.round();
    await world.round();
    expect((await world.round()).goal?.status).toBe("running");
  });
});
