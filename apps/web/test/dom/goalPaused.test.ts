/**
 * A goal one of its planner agents paused (round savepause1): who and why on its Overview,
 * with Resume; one thing under Needs you, resumed from there; and the round that paused it.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  STAGE_BUTLER_PAUSED_GOAL,
  STAGE_STOPPED_BY_SERVER,
  type GoalPauseView,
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
import { constraintPlace, pathOf } from "../../src/lib/place";
import { GOAL_PAUSED, PAUSED } from "../needsYouFixtures";
import { click, mountInto, settle, type Mounted } from "./dom";

const mounted: Mounted[] = [];
const closeAll = (): void => {
  for (const each of mounted.splice(0)) each.destroy();
};
afterEach(closeAll);

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const { pause } = GOAL_PAUSED;
const PAUSED_INTENT = PAUSED.intent;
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
const links = (root: ParentNode | null): readonly string[] =>
  [...(root?.querySelectorAll("a") ?? [])].map(
    (each) => `${text(each)} → ${each.getAttribute("href") ?? ""}`,
  );
const pausedBy = (): Element | null =>
  document.querySelector('[data-part="paused-by"]');

describe("the goal's Overview", () => {
  test("says which agent paused it, in which round, its reason and the constraint; Resume puts it away", async () => {
    const { fake } = await openGoal("overview", {
      status: "paused",
      pausedByPlanner: pause,
    });
    expect(text(pausedBy())).toStartWith("Paused by the main agent Round 7 ·");
    expect(text(pausedBy())).toContain(pause.reason);
    expect(text(pausedBy())).toEndWith(
      "Constraint “When the login stops working, pause the goal.”",
    );
    expect(links(pausedBy())).toEqual([
      "Round 7 → /t/acme-corp/goals/goal_1/planner?round=rnd_7",
      `“When the login stops working, pause the goal.” → ${pathOf(constraintPlace("acme-corp", "con_1"))}`,
    ]);
    const actions = document.querySelector(
      'section[aria-labelledby="goal-actions"]',
    );
    // Right above the actions, with no button of its own.
    expect(
      pausedBy()?.nextElementSibling?.getAttribute("aria-labelledby"),
    ).toBe("goal-actions");
    expect(buttons(pausedBy())).toEqual([]);
    expect(text(actions?.querySelector("button.primary") ?? null)).toBe(
      "Resume",
    );
    fake.onGoal = () => ok(goalView({ goalId: "goal_1", startedAt: 1 }));
    await press(actions, "Resume");
    expect(
      fake.calls.filter((call) => call.method === "pauseGoal").length,
    ).toBe(1);
    expect(pausedBy()).toBeNull();
    expect(buttons(actions)).toContain("Pause");
  });

  test("the ids in the reason read as short links; one it cannot match stays; a deleted rule is plain", async () => {
    const { app } = await openGoal("overview", {
      status: "paused",
      pausedByPlanner: {
        ...pause,
        reason: "It failed (att_1, att_other), so constraint con_1 says pause.",
      },
    });
    app.intents = [PAUSED_INTENT];
    await settle();
    expect(text(pausedBy())).toContain(
      "It failed (Attempt 1, att_other), so constraint says pause.",
    );
    expect(links(pausedBy()).map((each) => each.split(" → ")[0])).toEqual([
      "Round 7",
      "Attempt 1",
      "constraint",
      "“When the login stops working, pause the goal.”",
    ]);
    app.constraints.targetId = "acme-corp";
    app.constraints.view = new FakeServer().constraintsPage;
    await settle();
    expect(text(pausedBy())).toContain("so constraint con_1 says pause.");
    expect(links(pausedBy()).length).toBe(2);
  });

  test("a goal the operator paused names nobody", async () => {
    await openGoal("overview", { status: "paused" });
    expect(pausedBy()).toBeNull();
    expect(text()).toContain("Paused: no new planner rounds");
  });
});

describe("Needs you", () => {
  const openPage = async (
    paused: GoalPauseView = pause,
  ): Promise<{ fake: FakeServer; item: Element }> => {
    const fake = new FakeServer();
    fake.onIntents = () => ok({ intents: [PAUSED_INTENT] });
    fake.onPauseGoal = () => {
      fake.needsYouList = { items: [], goals: [], runningWorkers: 0 };
      return ok(goalView({ goalId: "goal_1", startedAt: 1 }));
    };
    fake.needsYouList = {
      items: [{ ...GOAL_PAUSED, pause: paused }],
      goals: [
        goalView({
          goalId: "goal_1",
          status: "paused",
          pausedByPlanner: paused,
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
      "The main agent paused the goal",
    );
    expect(text(item.querySelector('[data-part="reason"]'))).toBe(pause.reason);
    expect(text(item.querySelector('[data-part="constraint"]'))).toBe(
      "Constraint “When the login stops working, pause the goal.”",
    );
    const round = "/t/acme-corp/goals/goal_1/planner?round=rnd_7";
    expect(links(item)).toContain(`Round 7 → ${round}`);
    // The open icon goes there too, not to the Overview.
    expect(
      item
        .querySelector('a[aria-label="Open round 7 in the Planner tab"]')
        ?.getAttribute("href"),
    ).toBe(round);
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

  test("the attempts in the reason are read from the goal: short links", async () => {
    const { item, fake } = await openPage({
      ...pause,
      reason: "Attempt att_1 got 401 (obs_000002_att_1).",
      constraint: null,
    });
    expect(text(item.querySelector('[data-part="reason"]'))).toBe(
      "Attempt 1 got 401 (observation 2).",
    );
    expect(item.querySelector('[data-part="constraint"]')).toBeNull();
    expect(fake.calls.filter((call) => call.method === "intents").length).toBe(
      1,
    );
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
    text(document.querySelector('[data-part="round-standing"]'));
  const over = {
    status: "settled",
    disposition: "goal_paused",
    dispositionRationale: pause.reason,
    pauseConstraintId: "con_1",
    pause: { by: "main", tookEffect: true },
  } as const;

  test("the round says who paused the goal and why; its details have the constraint and the whole reason", async () => {
    await openGoal("planner", { status: "paused" }, over);
    expect(line()).toBe(`Paused by the main agent: ${pause.reason}`);
    await press(document.querySelector(".toolbar"), "Details");
    expect(text(document.querySelector("#round-details .rationale"))).toBe(
      pause.reason,
    );
    // An old server's round has no words for its rule: the link says what it is.
    const constraint = document.querySelector('[data-part="round-constraint"]');
    expect(text(constraint)).toBe("constraint");
    expect(constraint?.querySelector("a")?.getAttribute("href")).toContain(
      "con_1",
    );
    // The round list's line.
    expect(roundProgress(planRoundView(over))).toStartWith(
      "Paused the goal · ",
    );
  });

  test("a round the operator stopped or came before, or a filter, did not pause it, and says so", async () => {
    const no = { ...over, pause: { by: "main", tookEffect: false } } as const;
    await openGoal("planner", {}, no);
    expect(line()).toStartWith(
      "Meant to pause the goal, but you had paused or ended it first.",
    );
    expect(roundProgress(planRoundView(no))).toStartWith(
      "Meant to pause the goal · ",
    );
    closeAll();
    // A server stop after the agent recorded it: the goal is paused, by the agent it names.
    await openGoal(
      "planner",
      { status: "paused" },
      {
        ...over,
        status: "interrupted",
        pause: { by: "butler", tookEffect: true },
        stages: [stage(0, "main", { failure: STAGE_STOPPED_BY_SERVER })],
      },
    );
    expect(line()).toStartWith("Paused by the butler:");
    closeAll();
    await openGoal("planner", {}, { ...no, status: "interrupted" });
    expect(line()).toStartWith(
      "Meant to pause the goal, but you stopped the round.",
    );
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
    expect(line()).toStartWith("Meant to pause the goal, but a safety filter");
    closeAll();
    await openGoal("planner", {}, { status: "settled" });
    expect(line()).not.toContain("ause");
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
        pause: { by: "butler", tookEffect: true },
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
    expect(steps[1]?.getAttribute("aria-label")).toBe("Main agent, not run");
    expect(line()).toStartWith("Paused by the butler:");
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
