/**
 * A goal paused by one of its own planner agents (round savepause1), in whole rounds over
 * MCP: the models are scripted ({@link fallbackWorld}); the supervisor, `pause_goal` and the
 * file are real.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { STAGE_BUTLER_PAUSED_GOAL } from "@bit/contracts";
import { PAUSE_HELD_NOTE, PAUSE_RECORDED_NOTE } from "@bit/prompts";

import { goalAgentTask } from "../agent/taskContent";
import {
  GOAL,
  HOST,
  TARGET,
  conclude,
  fallbackWorld,
  intent,
  says,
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

const REASON =
  "The shop's test login answers 401. Put a working login in the facts, then resume.";
const RULE = "When the login stops working, pause the goal.";
const COUPON = "Does a coupon apply twice to one order?";

/** Pauses the goal, and keeps what it was answered. */
const pauses =
  (answers: Answered[] = [], constraintId?: string): Play =>
  async (agent) => {
    await agent.call("read_task");
    answers.push(
      await agent.call("pause_goal", {
        reason: REASON,
        ...(constraintId === undefined ? {} : { constraint_id: constraintId }),
      }),
    );
  };

/** Reads its task and keeps it, then waits. */
const reads =
  (kept: string[]): Play =>
  async (agent) => {
    kept.push((await agent.call("read_task")).text);
    expect(
      (await conclude(agent, "waiting", "Workers are out.")).text,
    ).toContain("waiting");
  };

const rule = (world: FallbackWorld) =>
  world.onStore((store) =>
    store.writeConstraint(TARGET, {
      nodePath: null,
      kind: "policy",
      rule: RULE,
      why: null,
    }),
  );
const resume = (world: FallbackWorld) =>
  world.onStore((store) => store.setGoalPaused(HOST, GOAL, false));

describe("the main agent pauses the goal", () => {
  test("with a constraint: the goal is paused once the round is over, the pages are told, no round starts; after Resume the next round is told, and the one after it is not", async () => {
    const answers: Answered[] = [];
    const tasks: string[] = [];
    // The first needs the constraint's id, which the world gives.
    const plays: Play[] = [];
    const next: Play = (agent) => plays.shift()?.(agent);
    const world = await worldOf(
      { planner: [next, next, next] },
      { fallback: null },
    );
    const { id } = await rule(world);
    plays.push(pauses(answers, id), reads(tasks), reads(tasks));
    const goalTask = () =>
      world.onStore((store) =>
        goalAgentTask(store, { goalId: GOAL, targetName: "shop" }),
      );
    const before = await goalTask();

    const ended = await world.round();
    // The goal's chats learn of it as of every change of their goal: a new revision of
    // their task, which says who paused it and why.
    const after = await goalTask();
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(JSON.stringify(after.task)).toContain(
      "The main agent of planner round 1 paused this goal, saying",
    );
    expect(JSON.stringify(before.task)).not.toContain("paused this goal");
    expect(answers[0]?.data).toMatchObject({ note: PAUSE_RECORDED_NOTE });
    expect(ended.round).toMatchObject({
      status: "settled",
      disposition: "goal_paused",
      dispositionRationale: REASON,
      pauseConstraintId: id,
      pauseConstraintRule: RULE,
      pauseAgent: "main",
      pausedGoal: true,
    });
    expect(ended.goal).toMatchObject({
      status: "paused",
      pausedByPlanner: {
        agent: "main",
        roundNumber: 1,
        reason: REASON,
        constraint: { constraintId: id, rule: RULE },
      },
    });
    expect(world.signals).toContainEqual(
      expect.objectContaining({ _tag: "goalChanged", goalId: GOAL }),
    );
    expect(String(await world.start().catch(String))).toContain("paused");

    await resume(world);
    await world.round();
    await world.round();
    expect(tasks[0]).toContain("The goal was paused and resumed (1)");
    expect(tasks[0]).toContain("the main agent of round 1 paused it");
    expect(tasks[0]).toContain(REASON);
    expect(tasks[0]).toContain(id);
    expect(tasks[0]).toContain("The operator has seen to it.");
    // The one after it has the pause no more, but still when the goal was last resumed: the
    // ends from before it stay in the record.
    expect(tasks[1]).not.toContain("The goal was paused and resumed (");
    expect(tasks[1]).not.toContain(REASON);
    expect(tasks[1]).toContain("- The last Resume was at ");
  });

  test("paused again for another reason between two messages of a goal chat: its task has a new revision", async () => {
    const world = await worldOf(
      { planner: [pauses(), pauses()] },
      { fallback: null },
    );
    const goalTask = () =>
      world.onStore((store) =>
        goalAgentTask(store, { goalId: GOAL, targetName: "shop" }),
      );
    await world.round();
    const first = await goalTask();
    expect((await goalTask()).fingerprint).toBe(first.fingerprint);
    await resume(world);
    await Bun.sleep(5);
    expect((await world.round()).goal?.status).toBe("paused");
    expect((await goalTask()).fingerprint).not.toBe(first.fingerprint);
  });

  test("a refused call says what to do, and the round can still end either way", async () => {
    const answers: Answered[] = [];
    const world = await worldOf(
      {
        planner: [
          async (agent) => {
            await agent.call("read_task");
            answers.push(
              await agent.call("pause_goal", {
                reason: REASON,
                constraint_id: "con_nope",
              }),
              await agent.call("pause_goal", { reason: " " }),
              await conclude(agent, "waiting", "Workers are out."),
              await agent.call("pause_goal", { reason: REASON }),
            );
          },
        ],
      },
      { fallback: null },
    );
    const ended = await world.round();
    expect(answers.map((each) => each.failed)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(answers[0]?.text).toContain("unknown_constraint");
    expect(answers[0]?.text).toContain("read_constraints lists them");
    expect(answers[1]?.text).toContain("reason is empty");
    expect(answers[3]?.text).toContain("a round concludes once");
    expect(ended.goal?.status).toBe("running");
  });

  test("stopped by the operator after it: the round ends and the goal runs on", async () => {
    let paused = (): void => undefined;
    const recorded = new Promise<void>((done) => {
      paused = done;
    });
    const world = await worldOf(
      {
        planner: [
          async (agent) => {
            await pauses()(agent);
            paused();
            await agent.interrupted;
          },
        ],
      },
      { fallback: null },
    );
    const { roundId } = await world.start();
    await recorded;
    await world.plan((planner) => planner.stop(roundId));
    const ended = await world.settled(roundId);
    expect(ended.round).toMatchObject({
      status: "interrupted",
      disposition: "goal_paused",
      pauseAgent: "main",
      pausedGoal: false,
    });
    expect(ended.goal?.status).toBe("running");
  });
});

describe("in a round with a fallback", () => {
  test("not refused: the evaluator reads the pause, and the goal pauses after it", async () => {
    const answers: Answered[] = [];
    let during: string | undefined;
    const world: FallbackWorld = await worldOf({
      planner: [pauses(answers)],
      evaluator: [
        async (agent) => {
          during = (await world.onStore((store) => store.loadGoal(GOAL)))
            ?.status;
          await says("not_refused")(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(answers[0]?.data).toMatchObject({ note: PAUSE_HELD_NOTE });
    expect(world.session("evaluator").prompt).toContain("pause_goal");
    expect(world.session("evaluator").prompt).toContain(REASON);
    expect(during).toBe("running");
    expect(ended.goal).toMatchObject({
      status: "paused",
      pausedByPlanner: { agent: "main", constraint: null },
    });
  });

  test("refused: the fallback is told of the pause that has no effect, plans, and the goal runs on", async () => {
    const tasks: string[] = [];
    const world = await worldOf({
      planner: [pauses()],
      evaluator: [
        says("refused", "It paused rather than plan the coupon question."),
        says("not_refused"),
      ],
      fallback: [
        async (agent) => {
          tasks.push((await agent.call("read_task")).text);
          await intent(agent, COUPON);
          await conclude(agent);
        },
      ],
    });
    const ended = await world.round();
    expect(tasks[0]).toContain(
      "The end it recorded, which has no effect: goal_paused, because",
    );
    expect(ended.round.disposition).toBe("actionable");
    expect(ended.goal?.status).toBe("running");
  });

  test("the fallback pauses it too, once its own run was looked at", async () => {
    const world = await worldOf({
      planner: [pauses()],
      evaluator: [
        says("refused", "It paused rather than plan the coupon question."),
        says("not_refused"),
      ],
      fallback: [pauses()],
    });
    const ended = await world.round();
    expect(ended.goal).toMatchObject({
      status: "paused",
      pausedByPlanner: { agent: "fallback" },
    });
  });
});

describe("the butler pauses the goal", () => {
  test("the round ends there: no main agent, no evaluator, no fallback, and each row says why; after Resume the butler is told too", async () => {
    let noteId = "";
    const inbox: string[] = [];
    const tasks: string[] = [];
    const world = await worldOf({
      butler: [
        pauses(),
        async (agent) => {
          inbox.push((await agent.call("read_task")).text);
          await agent.call("resolve_planner_note", {
            operation_id: "op-resolve",
            note_id: noteId,
            outcome: "declined",
            reason: "The operator put a new login in the facts.",
          });
        },
      ],
      planner: [reads(tasks)],
      evaluator: [says("not_refused")],
    });
    // Something in its inbox: a round with none does not run its butler.
    await world.onStore((store) =>
      store.sendNote(
        {
          callerScope: `${TARGET}/goal/${GOAL}`,
          targetId: TARGET,
          goalId: GOAL,
        },
        { operationId: "op-note", text: "The login is dead.", intentIds: [] },
      ),
    );
    noteId =
      (await world.onStore((store) => store.plannerNotes(GOAL)))[0]?.noteId ??
      "";
    const { roundId } = await world.start();
    const ended = await world.settled(roundId);
    const all = await world.onStore((store) => store.roundStages(roundId));
    expect(
      all.map((stage) => [stage.kind, stage.status, stage.failure]),
    ).toEqual([
      ["butler", "done", null],
      ["main", "skipped", STAGE_BUTLER_PAUSED_GOAL],
      ["evaluator", "skipped", STAGE_BUTLER_PAUSED_GOAL],
      ["fallback", "skipped", STAGE_BUTLER_PAUSED_GOAL],
      ["evaluator", "skipped", STAGE_BUTLER_PAUSED_GOAL],
    ]);
    expect(ended.round).toMatchObject({
      status: "settled",
      disposition: "goal_paused",
    });
    expect(ended.goal).toMatchObject({
      status: "paused",
      pausedByPlanner: { agent: "butler", reason: REASON },
    });
    expect(world.opened.map((each) => each.stage)).toEqual(["butler"]);

    await resume(world);
    await world.round();
    for (const told of [inbox[0], tasks[0]]) {
      expect(told).toContain("The goal was paused and resumed (1)");
      expect(told).toContain("the butler of round 1 paused it");
    }
  });
});
