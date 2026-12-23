/**
 * A goal's definition in a DOM (round goaldef; UAT items 5 and 7): the New goal dialog's
 * checkbox and two criteria, the definition on the Goals list and on Overview, the
 * "Not met · ruled out" ending, and the line that says the planner is out of ideas.
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalView, PlanRoundView } from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import type { GoalTab } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  liveActivity,
  liveCursor,
  liveGoalAgentCall,
  ok,
  planRoundView,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode = document.body): string =>
  (root.textContent ?? "").replace(/\s+/g, " ").trim();

const NOW = Date.now();

const open = async (
  goals: GoalView[],
  options: {
    readonly goal?: string;
    readonly tab?: GoalTab;
    readonly rounds?: readonly PlanRoundView[];
  } = {},
): Promise<{ app: App; fake: FakeServer; clock: FakeCountdown }> => {
  const fake = new FakeServer();
  fake.onGoals = () => ok({ goals });
  fake.onGoal = (_b, _t, goalId) =>
    ok(goals.find((each) => each.goalId === goalId) ?? goalView({ goalId }));
  if (options.rounds !== undefined) {
    const rounds = options.rounds;
    fake.onGoalRounds = () => ok({ rounds: [...rounds] });
  }
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  if (options.goal !== undefined) app.openGoal(options.goal, options.tab);
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  return { app, fake, clock };
};

const PLAIN = goalView({
  goalId: "goal_plain",
  title: "Check that a coupon applies once per order.",
  updatedAt: NOW - 60_000,
});
const DEFINED = goalView({
  goalId: "goal_defined",
  title: "Find out which key the login limiter counts by.",
  endsOnFinding: false,
  positiveCriterion: "The key is named and shown on two requests.",
  negativeCriterion: "Every header variant was tried and none changes the key.",
  updatedAt: NOW - 120_000,
});
const RULED_OUT = goalView({
  goalId: "goal_ruled",
  title: "Can a coupon be applied twice to one order?",
  status: "completed_not_met",
  endedAt: NOW - 3_600_000,
  endedBy: "planner",
  endReason:
    "Paths covered: checkout and the cart API. Untested: the mobile API, out of scope.",
  endedInRound: { roundId: "rnd_4", number: 4, nothingNewRounds: null },
  negativeCriterion: "Every redemption path refuses the second use.",
  endBasis: {
    kind: "ruled_out",
    findingIds: [],
    observationIds: ["obs_a", "obs_b"],
    criterion: "Every redemption path refuses the second use.",
  },
  updatedAt: NOW - 3_600_000,
});
const MET = goalView({
  goalId: "goal_met",
  title: "Can a coupon be applied twice to one order?",
  status: "completed_met",
  endedAt: NOW - 3_600_000,
  endedBy: "planner",
  endReason: "F-3 shows the second redemption.",
  endedInRound: { roundId: "rnd_2", number: 2, nothingNewRounds: null },
  endBasis: {
    kind: "finding",
    findingIds: ["F-3"],
    observationIds: ["obs_p"],
  },
  updatedAt: NOW - 3_600_000,
});
/** Ended Not met by the rounds-in-a-row rule: the planner never ruled it out. */
const NOT_MET = goalView({
  goalId: "goal_not_met",
  title: "Does the export leak another account's rows?",
  status: "completed_not_met",
  endedAt: NOW - 3_600_000,
  endedBy: "planner",
  endReason: "2 rounds in a row found nothing new.",
  endedInRound: { roundId: "rnd_5", number: 5, nothingNewRounds: 2 },
  updatedAt: NOW - 3_600_000,
});

const field = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`no #${id}`);
  return found as T;
};

const type = (id: string, value: string): void => {
  const area = field<HTMLTextAreaElement>(id);
  area.value = value;
  area.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("the New goal dialog carries the goal's definition (round goaldef)", () => {
  test("Ends on a finding is ticked by default, the two criteria are optional, and a goal made untouched sends the tick and no criterion", async () => {
    const { app, fake } = await open([PLAIN]);
    app.openGoalDialog();
    await settle();
    const tick = field<HTMLInputElement>("goal-ends-on-finding");
    expect(tick.type).toBe("checkbox");
    expect(tick.checked).toBe(true);
    expect(
      text(document.querySelector('label[for="goal-ends-on-finding"]')!),
    ).toBe("Ends on a finding");
    expect(text(field("goal-ends-on-finding-hint"))).toBe(
      "The planner closes it met only on an accepted finding.",
    );
    // The operator's own names for the two fields.
    expect(
      text(document.querySelector('label[for="goal-positive-criterion"]')!),
    ).toBe("When should this goal be ended as a confident positive Optional");
    expect(
      text(document.querySelector('label[for="goal-negative-criterion"]')!),
    ).toBe("When should this goal be ended as a confident negative Optional");
    expect(field<HTMLTextAreaElement>("goal-positive-criterion").value).toBe(
      "",
    );
    expect(field<HTMLTextAreaElement>("goal-negative-criterion").value).toBe(
      "",
    );

    app.goalTitle = "Check that a coupon cannot be applied twice.";
    await app.createGoal();
    const sent = fake.calls.find((call) => call.method === "createGoal");
    const draft = sent?.args[2] as Record<string, unknown>;
    expect(draft["endsOnFinding"]).toBe(true);
    expect("positiveCriterion" in draft).toBe(false);
    expect("negativeCriterion" in draft).toBe(false);
  });

  test("unticked it is a knowledge goal, and the criteria typed are sent trimmed", async () => {
    const { app, fake } = await open([PLAIN]);
    app.openGoalDialog();
    await settle();
    click(field("goal-ends-on-finding"));
    await settle();
    expect(app.goalEndsOnFinding).toBe(false);
    expect(text(field("goal-ends-on-finding-hint"))).toBe(
      "A knowledge goal: the planner can close it met with no finding.",
    );
    type("goal-positive-criterion", "  The limiter's key is named.  ");
    type("goal-negative-criterion", "   ");
    await settle();
    app.goalTitle = "Find out which key the limiter counts by.";
    await app.createGoal();
    const sent = fake.calls.find((call) => call.method === "createGoal");
    const draft = sent?.args[2] as Record<string, unknown>;
    expect(draft["endsOnFinding"]).toBe(false);
    expect(draft["positiveCriterion"]).toBe("The limiter's key is named.");
    // A blank criterion is not a criterion.
    expect("negativeCriterion" in draft).toBe(false);
  });

  test("the dialog opens fresh each time: ticked, with no criteria", async () => {
    const { app } = await open([PLAIN]);
    app.openGoalDialog();
    await settle();
    click(field("goal-ends-on-finding"));
    type("goal-positive-criterion", "Something.");
    await settle();
    app.closeGoalDialog();
    await settle();
    app.openGoalDialog();
    await settle();
    expect(field<HTMLInputElement>("goal-ends-on-finding").checked).toBe(true);
    expect(field<HTMLTextAreaElement>("goal-positive-criterion").value).toBe(
      "",
    );
  });
});

describe("the definition is shown where the goal is shown (round goaldef)", () => {
  test("the Goals list: one line under the title, an empty criterion left out", async () => {
    await open([PLAIN, DEFINED]);
    const lines = [...document.querySelectorAll("td .definition")].map((each) =>
      text(each),
    );
    expect(lines).toEqual([
      "Ends on a finding",
      "Knowledge goal · Positive when: The key is named and shown on two requests. · Negative when: Every header variant was tried and none changes the key.",
    ]);
  });

  test("Overview: the checkbox's answer and each criterion that is set; a goal with none shows neither criterion", async () => {
    await open([DEFINED], { goal: "goal_defined" });
    const rows = [
      ...document.querySelectorAll('dl[aria-label="How this goal ends"] div'),
    ].map((each) => text(each));
    expect(rows).toEqual([
      "Ends on a finding No: a knowledge goal, which can be met with no finding.",
      "End as a confident positive when The key is named and shown on two requests.",
      "End as a confident negative when Every header variant was tried and none changes the key.",
    ]);
  });

  test("Overview of a goal with no criteria: one row, ticked", async () => {
    await open([PLAIN], { goal: "goal_plain" });
    const rows = [
      ...document.querySelectorAll('dl[aria-label="How this goal ends"] div'),
    ].map((each) => text(each));
    expect(rows).toEqual([
      "Ends on a finding Yes: its planner closes it met only on an accepted finding.",
    ]);
    expect(text()).not.toContain("confident positive");
    expect(text()).not.toContain("confident negative");
  });
});

describe("how a planner's close reads (round goaldef)", () => {
  test("a ruled-out goal says Not met · ruled out on Overview, in the title bar and on the list, with what it rests on", async () => {
    await open([RULED_OUT], { goal: "goal_ruled" });
    expect(text(document.querySelector(".record-head")!)).toContain(
      "Not met · ruled out · recorded by the planner · round 4",
    );
    expect(
      [...document.querySelectorAll(".record .basis")].map((each) =>
        text(each),
      ),
    ).toEqual([
      "Basis: the negative observations it cites",
      "Observations cited: obs_a, obs_b",
      "Criterion satisfied: Every redemption path refuses the second use.",
    ]);
    expect(text()).toContain("Untested: the mobile API, out of scope.");
    expect(
      text(document.querySelector(".titlebar .right") ?? document),
    ).toContain("Not met · ruled out");
  });

  test("the list row of a ruled-out goal says so, and a goal ended by the rounds-in-a-row rule does not", async () => {
    await open([RULED_OUT, NOT_MET]);
    const states = [...document.querySelectorAll("td.status .state")].map(
      (each) => text(each),
    );
    expect(states.filter((each) => each.includes("ruled out"))).toHaveLength(1);
    expect(states.join(" | ")).toContain("Not met · ruled out");
  });

  test("a met close shows the finding it rests on", async () => {
    await open([MET], { goal: "goal_met" });
    expect(
      [...document.querySelectorAll(".record .basis")].map((each) =>
        text(each),
      ),
    ).toEqual(["Basis: 1 finding (F-3)", "Observations cited: obs_p"]);
  });

  test("an ending with no basis recorded shows none", async () => {
    await open([NOT_MET], { goal: "goal_not_met" });
    expect(document.querySelectorAll(".record .basis").length).toBe(0);
    expect(text()).not.toContain("ruled out");
  });
});

describe("the planner out of ideas is said on Overview (round goaldef)", () => {
  const STALLED = planRoundView({
    goalId: "goal_plain",
    number: 3,
    disposition: "no_useful_next_action",
    dispositionRationale: "Nothing the graph does not already answer.",
    nothingNew: true,
    nothingNewStreak: 1,
    notMetAfter: 2,
  });

  test("a running goal whose newest round found nothing worth doing says so, and how far toward Not met it is", async () => {
    await open([PLAIN], {
      goal: "goal_plain",
      rounds: [STALLED],
    });
    expect(text()).toContain(
      "The planner is out of ideas: round 3 found nothing worth doing (1 of 2 rounds toward Not met). Steer it from the chat, send it a note, or end the goal.",
    );
  });

  test("a round that made work says nothing of the kind", async () => {
    await open([PLAIN], {
      goal: "goal_plain",
      rounds: [planRoundView({ goalId: "goal_plain" })],
    });
    expect(text()).not.toContain("out of ideas");
  });
});

describe("an edit the goal agent saved shows on the open goal without a reload (round goaldef, fix 1)", () => {
  const EDITED = {
    ...DEFINED,
    title: "Find out which header the login limiter counts by.",
    negativeCriterion: "GET /api/limits answers 404 or states no limit.",
  };
  const overview = (): string =>
    [...document.querySelectorAll('dl[aria-label="How this goal ends"] div')]
      .map((each) => text(each))
      .join(" | ");
  /** The goal open on Overview with the history replayed, and the list the server reads. */
  const openDefined = async () => {
    const goals = [DEFINED];
    const opened = await open(goals, { goal: "goal_defined" });
    opened.fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    return { ...opened, goals };
  };
  /** `edit_goal`'s confirming call, as either harness narrates it. */
  const call = (goalId = "goal_defined") =>
    liveGoalAgentCall("edit_goal", {
      goalId,
      over: {
        id: "activity:call",
        callId: "toolu_edit",
        input: '{"confirm_change_id":"chg_1"}',
      },
    });
  /**
   * Its result as **Claude Code** narrates it: a `tool_result` block names the call it
   * answers and no tool, so `tool` and `toolName` are null and `callId` is all there is.
   */
  const claudeCodeResult = (over: Parameters<typeof liveActivity>[0] = {}) =>
    liveActivity({
      id: "activity:result",
      kind: "tool.result",
      attemptId: null,
      goalId: "goal_defined",
      headline: "Tool result",
      tool: null,
      toolName: null,
      input: null,
      output: '{"saved":true}',
      callId: "toolu_edit",
      outcome: "ok",
      ...over,
    });

  test("Claude Code: the result names no tool, and is paired with its edit_goal call by call id", async () => {
    const { app, fake, goals } = await openDefined();
    expect(overview()).toContain(
      "End as a confident negative when Every header variant was tried and none changes the key.",
    );
    fake.watch.send(call());
    await settle();
    const before = fake.countOf("goal");
    const briefings = fake.countOf("goalBriefing");
    // The agent's save: the server now reads the edited goal.
    goals[0] = EDITED;
    fake.watch.send(claudeCodeResult());
    await settle();
    await settle();
    expect(fake.countOf("goal")).toBe(before + 1);
    // The Briefing tab carries the title and how the goal ends (review 2, L1).
    expect(fake.countOf("goalBriefing")).toBe(briefings + 1);
    expect(overview()).toBe(
      "Ends on a finding No: a knowledge goal, which can be met with no finding. | End as a confident positive when The key is named and shown on two requests. | End as a confident negative when GET /api/limits answers 404 or states no limit.",
    );
    // The title bar and the Goals list read the same goal.
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Find out which header the login limiter counts by.",
    );
    expect(app.goals.map((each) => each.title).join(" | ")).toBe(
      "Find out which header the login limiter counts by.",
    );
  });

  test("Pi: the result carries the tool's name itself, and needs no call to be read", async () => {
    const { fake, goals } = await openDefined();
    const before = fake.countOf("goal");
    goals[0] = EDITED;
    fake.watch.send(
      claudeCodeResult({
        headline: "edit_goal",
        tool: "edit_goal",
        toolName: "edit_goal",
      }),
    );
    await settle();
    await settle();
    expect(fake.countOf("goal")).toBe(before + 1);
    expect(overview()).toContain(
      "End as a confident negative when GET /api/limits answers 404 or states no limit.",
    );
  });

  test("a nameless result re-reads nothing when its call is another tool's, is another goal's, or is not held", async () => {
    const { fake } = await openDefined();
    fake.watch.send(
      liveGoalAgentCall("steer_planner", {
        goalId: "goal_defined",
        over: { id: "activity:steer", callId: "toolu_steer" },
      }),
    );
    fake.watch.send(
      liveGoalAgentCall("edit_goal", {
        goalId: "goal_other",
        over: { id: "activity:other", callId: "toolu_other" },
      }),
    );
    await settle();
    const before = fake.countOf("goal");
    fake.watch.send(
      claudeCodeResult({ id: "activity:r1", callId: "toolu_steer" }),
    );
    fake.watch.send(
      claudeCodeResult({
        id: "activity:r2",
        callId: "toolu_other",
        goalId: "goal_other",
      }),
    );
    fake.watch.send(
      claudeCodeResult({ id: "activity:r3", callId: "toolu_unseen" }),
    );
    fake.watch.send(claudeCodeResult({ id: "activity:r4", callId: null }));
    await settle();
    await settle();
    expect(fake.countOf("goal")).toBe(before);
  });

  /** The Goals list's rows as text. */
  const rows = (): string =>
    [...document.querySelectorAll("tr.row")].map((each) => text(each)).join();

  test("leaving for the Goals list reads it, so a save that landed on the way shows (review 2, L2)", async () => {
    const { app, fake, goals } = await openDefined();
    const before = fake.countOf("goals");
    goals[0] = EDITED;
    app.toSection("goals");
    await settle();
    expect(fake.countOf("goals")).toBe(before + 1);
    expect(rows()).toContain(
      "Find out which header the login limiter counts by.",
    );
  });

  test("a save that lands while the Goals list is on screen re-reads the list (review 2, L2)", async () => {
    const { app, fake, goals, clock } = await openDefined();
    fake.watch.send(call());
    app.toSection("goals");
    await settle();
    expect(rows()).toContain("Find out which key the login limiter counts by.");
    const before = fake.countOf("goals");
    goals[0] = EDITED;
    fake.watch.send(claudeCodeResult());
    await settle();
    clock.live.find((armed) => armed.ms === GOALS_REFRESH_MS)?.fire();
    await settle();
    expect(fake.countOf("goals")).toBe(before + 1);
    expect(rows()).toContain(
      "Find out which header the login limiter counts by.",
    );
  });
});
