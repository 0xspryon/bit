/**
 * A goal one of its planner agents paused (round savepause1): who and why on its Overview,
 * with Resume; one thing under Needs you, resumed from there; and the round that paused it.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  STAGE_BUTLER_PAUSED_GOAL,
  type GoalView,
  type PlanRoundView,
  type RoundStageView,
  type StageKind,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { roundProgress } from "../../src/lib/plannerView.svelte";
import NeedsYou from "../../src/lib/screens/NeedsYou.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  ok,
  planRoundView,
  refused,
  roundNarration,
} from "../fakeServer";
import { GOAL_PAUSED } from "../needsYouFixtures";
import { click, mountInto, settle, type Mounted } from "./dom";

const mounted: Mounted[] = [];
const closeAll = (): void => {
  for (const each of mounted.splice(0)) each.destroy();
};
afterEach(closeAll);

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const { pause } = GOAL_PAUSED;
const buttons = (root: ParentNode | null | undefined): readonly string[] =>
  [...(root?.querySelectorAll("button") ?? [])].map((each) => text(each));
const press = async (root: ParentNode | null, name: string): Promise<void> => {
  const found = [...(root?.querySelectorAll("button") ?? [])].find(
    (each) => text(each) === name,
  );
  if (found === undefined) throw new Error(`no ${name}`);
  click(found);
  await settle();
  await settle();
};

const connected = async (fake: FakeServer): Promise<App> => {
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return app;
};

const openGoal = async (
  tab: "overview" | "planner",
  over: Partial<GoalView>,
  round?: Partial<PlanRoundView>,
) => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", startedAt: 1, ...over });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onStageNarration = (_b, _t, _g, roundId) =>
    ok(roundNarration({ roundId }));
  if (round !== undefined)
    fake.onGoalRounds = () => ok({ rounds: [planRoundView(round)] });
  const app = await connected(fake);
  app.openGoal("goal_1", tab);
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};
const pausedBy = (): Element | null =>
  document.querySelector('[data-part="paused-by"]');

describe("the goal's Overview", () => {
  test("says which agent paused it, in which round, its reason and the constraint; Resume puts it away", async () => {
    const { fake } = await openGoal("overview", {
      status: "paused",
      pausedByPlanner: pause,
    });
    expect(text(pausedBy())).toStartWith(
      "Paused by the main agent · round 7 ·",
    );
    expect(text(pausedBy())).toContain(`“${pause.reason}”`);
    expect(text(pausedBy())).toContain(
      "Your constraint asks for it: “When the login stops working, pause the goal.”",
    );
    const actions = document.querySelector(
      'section[aria-labelledby="goal-actions"]',
    );
    fake.onGoal = () => ok(goalView({ goalId: "goal_1", startedAt: 1 }));
    await press(actions, "Resume");
    expect(
      fake.calls.filter((call) => call.method === "pauseGoal").length,
    ).toBe(1);
    expect(pausedBy()).toBeNull();
    expect(buttons(actions)).toContain("Pause");
  });

  test("a goal the operator paused names nobody", async () => {
    await openGoal("overview", { status: "paused" });
    expect(pausedBy()).toBeNull();
    expect(text()).toContain("Paused: no new planner rounds");
  });
});

describe("Needs you", () => {
  const openPage = async (): Promise<{ fake: FakeServer; item: Element }> => {
    const fake = new FakeServer();
    fake.onPauseGoal = () => {
      fake.needsYouList = { items: [], goals: [], runningWorkers: 0 };
      return ok(goalView({ goalId: "goal_1", startedAt: 1 }));
    };
    fake.needsYouList = {
      items: [GOAL_PAUSED],
      goals: [
        goalView({
          goalId: "goal_1",
          status: "paused",
          pausedByPlanner: pause,
        }),
      ],
      runningWorkers: 0,
    };
    const app = await connected(fake);
    app.toSection("needs-you");
    await settle();
    mounted.push(mountInto(NeedsYou, { app }));
    await settle();
    const item = document.querySelector("li[data-item]");
    if (item === null) throw new Error("nothing waits");
    return { fake, item };
  };

  test("one entry: who, the whole reason, the constraint, the goal, and Resume, which settles it", async () => {
    const { fake, item } = await openPage();
    expect(document.querySelectorAll("li[data-item]").length).toBe(1);
    expect(text(item)).toContain("Goal paused");
    expect(text(item.querySelector("h2"))).toBe(
      "The main agent of round 7 paused the goal",
    );
    expect(text(item)).toContain(`Why: ${pause.reason}`);
    expect(text(item)).toContain(
      "Your constraint: When the login stops working, pause the goal.",
    );
    expect(item.querySelector("a")?.getAttribute("href")).toContain(
      "/goals/goal_1",
    );
    expect(buttons(item.querySelector(".choices"))).toEqual(["Resume"]);
    await press(item.querySelector(".choices"), "Resume");
    expect(
      fake.calls
        .filter((call) => call.method === "pauseGoal")
        .map((call) => call.args.slice(1)),
    ).toEqual([["acme-corp", "goal_1", { paused: false }]]);
    expect(
      text(document.querySelector("li[data-settled] .settled")),
    ).toStartWith("Resumed");
  });

  test("a Resume the server refuses says why and leaves it there", async () => {
    const { fake, item } = await openPage();
    fake.onPauseGoal = () =>
      refused({
        _tag: "GoalRefused",
        reason: "conflict",
        detail: "goal goal_1 has ended",
      } as never);
    await press(item.querySelector(".choices"), "Resume");
    expect(text(document.querySelector("li[data-item]"))).toContain(
      "goal goal_1 has ended",
    );
    expect(document.querySelector("li[data-settled]")).toBeNull();
  });
});

describe("the Planner tab", () => {
  const stage = (
    at: number,
    kind: StageKind,
    over: Partial<RoundStageView> = {},
  ): RoundStageView => ({
    stage: at,
    kind,
    definitionId: kind === "evaluator" ? "main-agent-evaluator" : "main-agent",
    brief: "",
    requested: { harness: "pi", model: "zai/glm-5.3", thinking: null },
    ran: {
      instanceId: "pi",
      providerId: "zai",
      modelId: "glm-5.3",
      thinking: null,
    },
    status: "done",
    failure: null,
    harnessSessionId: `ses_${String(at)}`,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    drafts: 0,
    suggestions: 0,
    given: { drafts: 0, suggestions: 0 },
    messageChars: 1_000,
    safetyStops: [],
    check: null,
    recordedEnd: null,
    ...over,
  });
  const line = (): string =>
    text(document.querySelector('[data-part="round-pause"]'));
  const over = {
    status: "settled",
    disposition: "goal_paused",
    dispositionRationale: pause.reason,
    pauseConstraintId: "con_1",
  } as const;

  test("the round reads Paused the goal, with its constraint and the reason", async () => {
    await openGoal("planner", { status: "paused" }, over);
    expect(line()).toBe("Paused the goal · constraint con_1");
    expect(text(document.querySelector(".rationale"))).toBe(pause.reason);
    // The round list's line.
    expect(roundProgress(planRoundView(over))).toStartWith(
      "Paused the goal · ",
    );
  });

  test("a round the operator stopped, or a filter, did not pause it, and says so", async () => {
    await openGoal("planner", {}, { ...over, status: "interrupted" });
    expect(line()).toStartWith("It meant to pause the goal, but you stopped");
    closeAll();
    await openGoal(
      "planner",
      {},
      {
        ...over,
        stopped: {
          stage: 1,
          kind: "main",
          by: "filter",
          words: "W.",
          quote: null,
        },
      },
    );
    expect(line()).toStartWith("It meant to pause the goal, but a safety");
    closeAll();
    await openGoal("planner", {}, { status: "settled" });
    expect(line()).toBe("");
  });

  test("a butler that paused it: the round opens on the butler, and the stages after it say why they did not run", async () => {
    const notRun = {
      status: "skipped",
      failure: STAGE_BUTLER_PAUSED_GOAL,
      ran: null,
      startedAt: null,
    } as const;
    await openGoal(
      "planner",
      { status: "paused" },
      {
        ...over,
        stages: [
          stage(0, "butler", { status: "done" }),
          stage(1, "main", notRun),
          stage(2, "evaluator", notRun),
        ],
      },
    );
    const steps = [...document.querySelectorAll(".stepper .step")];
    expect(steps.map((each) => text(each.querySelector(".step-name")))).toEqual(
      ["Butler", "Main agent"],
    );
    expect(
      text(document.querySelector('.step[aria-selected="true"] .step-name')),
    ).toBe("Butler");
    expect(text(steps[1])).toContain("not run · the butler paused the goal");
    const main = steps[1];
    if (main === undefined) throw new Error("no main agent");
    click(main);
    await settle();
    await settle();
    expect(text(document.querySelector("#stage-panel"))).toContain(
      "Not run this round: its butler paused the goal.",
    );
    expect(text(document.querySelector("#stage-panel"))).not.toContain(
      "no worker of this goal was running",
    );
  });
});
