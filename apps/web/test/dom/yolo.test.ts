/**
 * YOLO mode in a DOM (round yolo1): the goal's switch and its dialog, Prepare in chat, a
 * refused check, the mark by the goal's status, what was decided for the operator with what
 * overrules each, the goal agent's question, and what the other pages say while it is on.
 *
 * Every assertion compares strings, never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  YoloRefused,
  type GoalPlannerChannelsView,
  type GoalView,
  type IntentView,
  type PendingQuestion,
  type PlanRoundView,
  type PlannerQuestionView,
  type WaitingDecisionView,
} from "@bit/contracts";
import { PREPARE_YOLO_MESSAGE } from "@bit/prompts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { constraintPlace, pathOf } from "../../src/lib/place";
import NeedsYou from "../../src/lib/screens/NeedsYou.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { YoloState } from "../../src/lib/yolo.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalConversationView,
  goalSettingsView,
  goalView,
  intentView,
  liveCursor,
  liveItem,
  ok,
  planRoundView,
  refused,
  triageView,
  unreachable,
} from "../fakeServer";
import { GOAL_PAUSED } from "../needsYouFixtures";
import {
  click,
  mountInto,
  press as pressKey,
  settle,
  type Mounted,
} from "./dom";

const mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted.splice(0)) each.destroy();
});

const AT = 1_790_000_000_000;
const text = (root: ParentNode | null | undefined = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const all = (selector: string, root: ParentNode = document): Element[] => [
  ...root.querySelectorAll(selector),
];
const button = (
  name: string,
  root: ParentNode | null = document,
): HTMLButtonElement => {
  const found = all("button", root ?? document).find(
    (each) => text(each) === name,
  );
  if (found === undefined) throw new Error(`no button "${name}"`);
  return found as HTMLButtonElement;
};
const push = async (name: string, root?: ParentNode | null): Promise<void> => {
  click(button(name, root));
  for (let index = 0; index < 4; index += 1) await settle();
};
const dialog = (): Element | null => document.querySelector('[role="dialog"]');
const section = (): Element | null =>
  document.querySelector('[data-part="yolo"]');
const toggle = (): HTMLInputElement =>
  document.getElementById("goal-yolo-switch") as HTMLInputElement;
const flip = async (): Promise<void> => {
  click(toggle());
  for (let index = 0; index < 4; index += 1) await settle();
};
const marks = (): readonly string[] => all("[data-yolo]").map(text);
const calls = (fake: FakeServer, method: string) =>
  fake.calls.filter((call) => call.method === method);
const link = (root: ParentNode | null | undefined, name: string): string =>
  all("a", root ?? document)
    .find((each) => text(each) === name)
    ?.getAttribute("href") ?? `no link "${name}"`;

const ON: GoalView["yolo"] = { since: AT, by: "switch" };

const decision = (
  over: Partial<WaitingDecisionView> & { readonly decisionId: string },
): WaitingDecisionView => ({
  kind: "approval",
  subjectId: "int_1",
  intentId: "int_1",
  about: "Can alice read bob's order?",
  decision: "run",
  answer: null,
  reason: "It is the goal's own question.",
  agent: "main",
  roundId: "rnd_4",
  roundNumber: 4,
  decidedAt: AT,
  overruledAt: null,
  overrule: "withdraw_intent",
  ...over,
});

interface Setup {
  readonly goal?: Partial<GoalView>;
  readonly decisions?: readonly WaitingDecisionView[];
  readonly intents?: readonly IntentView[];
  readonly rounds?: readonly PlanRoundView[];
  readonly questions?: readonly PlannerQuestionView[];
  readonly prepare?: (fake: FakeServer) => void;
}

const openGoal = async (
  tab: "overview" | "planner" | "chat" | "intents" | "settings",
  setup: Setup = {},
): Promise<{ app: App; fake: FakeServer; clock: FakeCountdown }> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", startedAt: 1, ...setup.goal });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onGoalDecisions = () => ok({ decisions: [...(setup.decisions ?? [])] });
  fake.onIntents = () => ok({ intents: [...(setup.intents ?? [])] });
  if (setup.rounds !== undefined)
    fake.onGoalRounds = () => ok({ rounds: [...(setup.rounds ?? [])] });
  if (setup.questions !== undefined) {
    const channels: GoalPlannerChannelsView = {
      goalId: "goal_1",
      questions: [...setup.questions],
      notes: [],
    };
    fake.onPlannerChannels = () => ok(channels);
  }
  setup.prepare?.(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", tab);
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  for (let index = 0; index < 4; index += 1) await settle();
  return { app, fake, clock };
};

describe("back after the live feed dropped", () => {
  test("what was decided meanwhile, and the planner's questions, are read again", async () => {
    let made: readonly WaitingDecisionView[] = [];
    const { fake, clock } = await openGoal("overview", {
      goal: { yolo: ON },
      prepare: (server) => {
        server.onGoalDecisions = () => ok({ decisions: [...made] });
      },
    });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const questions = calls(fake, "plannerChannels").length;
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    made = [decision({ decisionId: "d9", about: "Decided in the gap?" })];
    clock.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    for (let index = 0; index < 6; index += 1) await settle();
    expect(text()).toContain("Decided in the gap?");
    expect(calls(fake, "plannerChannels").length).toBe(questions + 1);
  });
});

describe("the goal's switch", () => {
  test("off: it says what waits, and on asks first; Turn on now sends one request, and the page and the title bar say it is on", async () => {
    const { fake } = await openGoal("overview");
    expect(toggle().checked).toBe(false);
    expect(text(section())).toBe(
      "YOLO mode Off. What needs your decision waits for you. On, the goal's own agents decide it, and you can overrule them.",
    );
    expect(marks()).toEqual([]);
    await flip();
    expect(calls(fake, "setGoalYolo").length).toBe(0);
    expect(toggle().checked).toBe(false);
    expect(dialog()?.getAttribute("aria-label") ?? text(dialog())).toContain(
      "Turn on YOLO mode?",
    );
    expect(
      all("button", dialog() ?? document)
        .map(text)
        .filter(Boolean),
    ).toEqual(["Cancel", "Prepare in chat", "Turn on now"]);
    await push("Turn on now", dialog());
    expect(
      calls(fake, "setGoalYolo").map((call) => call.args.slice(1)),
    ).toEqual([["acme-corp", "goal_1", { on: true }]]);
    expect(dialog()).toBeNull();
    expect(toggle().checked).toBe(true);
    expect(text(section())).toContain(
      "Nothing of this goal waits for your decision",
    );
    // A running goal's title bar has no status chip; the mark is there all the same.
    expect(marks()).toEqual(["YOLO"]);
  });

  test("the dialog says what each agent decides, what stays yours, and when it begins", async () => {
    await openGoal("overview", {
      prepare: (fake) => {
        fake.onGoalSettings = () => {
          const view = goalSettingsView({ goalId: "goal_1" });
          return ok({
            ...view,
            settings: {
              ...view.settings,
              planAutomatically: false,
              requireApproval: true,
            },
          });
        };
      },
    });
    await flip();
    expect(all("li", dialog() ?? document).map(text)).toEqual([
      "The main agent decides proposed intents, side-quests, its own questions and stopped workers. An intent that three workers in a row left with nothing recorded waits for you.",
      "The butler judges proposed constraints.",
      "A positive or a report nobody could check is tried once more, then left unchecked. It supports no finding until you check it.",
      "Still yours: critical actions, the scope, and what agents may do with services they reach. Agents can still pause the goal.",
    ]);
    expect(text(dialog()?.querySelector('[data-part="starts"]'))).toBe(
      "It applies from the next round, which starts now or right after the one that runs. Plan automatically is off: after the first round, a round starts only when you press Plan next, and an approved or new intent only when you press Run. “New intents need my approval” is off for as long as YOLO mode is on.",
    );
    await push("Cancel", dialog());
    expect(dialog()).toBeNull();
  });

  test("on a paused goal it begins on Resume, on one never started on Start; with the usual settings nothing more is said", async () => {
    await openGoal("overview", { goal: { status: "paused" } });
    await flip();
    expect(text(dialog()?.querySelector('[data-part="starts"]'))).toBe(
      "The goal is paused, so this begins when you resume it.",
    );
    mounted.splice(0).forEach((each) => each.destroy());
    await openGoal("overview", { goal: { status: "paused", startedAt: null } });
    await flip();
    expect(text(dialog()?.querySelector('[data-part="starts"]'))).toBe(
      "The goal is not started, so this begins when you start it.",
    );
  });

  test("a refused check stays in the dialog with what is missing and the way to the settings; nothing is on", async () => {
    const { fake } = await openGoal("overview", {
      prepare: (server) => {
        server.onSetGoalYolo = () =>
          refused(
            new YoloRefused({
              reason: "no_fallback",
              detail: "This goal has no fallback main agent. Set one first.",
            }),
          );
      },
    });
    await flip();
    const before = calls(fake, "goal").length;
    await push("Turn on now", dialog());
    expect(text(dialog()?.querySelector('[role="alert"]'))).toBe(
      "This goal has no fallback main agent. Set one first. Open the goal's settings",
    );
    expect(link(dialog(), "Open the goal's settings")).toBe(
      "/t/acme-corp/goals/goal_1/settings",
    );
    expect(toggle().checked).toBe(false);
    expect(marks()).toEqual([]);
    expect(calls(fake, "goal").length).toBe(before + 1);
    // Closed and opened again, the old refusal is gone.
    await push("Cancel", dialog());
    await flip();
    expect(dialog()?.querySelector('[role="alert"]') === null).toBe(true);
  });

  test("a refusal the settings cannot mend offers no way to them; no answer says so", async () => {
    const { fake } = await openGoal("overview", {
      prepare: (server) => {
        server.onSetGoalYolo = () =>
          refused(
            new YoloRefused({
              reason: "goal_ended",
              detail: "This goal has ended.",
            }),
          );
      },
    });
    await flip();
    await push("Turn on now", dialog());
    expect(text(dialog()?.querySelector('[role="alert"]'))).toBe(
      "This goal has ended.",
    );
    fake.onSetGoalYolo = () => unreachable("connection refused");
    await push("Turn on now", dialog());
    expect(text(dialog()?.querySelector('[role="alert"]'))).toBe(
      "No server answered at this address.",
    );
  });

  test("off needs no dialog; refused, it says so beside the switch, which stays on", async () => {
    const { fake } = await openGoal("overview", { goal: { yolo: ON } });
    expect(toggle().checked).toBe(true);
    fake.onSetGoalYolo = () => unreachable("connection refused");
    await flip();
    expect(dialog()).toBeNull();
    expect(toggle().checked).toBe(true);
    expect(text(section()?.querySelector('[role="alert"]'))).toBe(
      "No server answered at this address.",
    );
    fake.onSetGoalYolo = (_b, targetId, goalId) =>
      ok(goalView({ targetId, goalId }));
    await flip();
    expect(calls(fake, "setGoalYolo").at(-1)?.args[3]).toEqual({ on: false });
    expect(toggle().checked).toBe(false);
    expect(marks()).toEqual([]);
  });

  test("a fallback that cannot stand in is said on Overview and by the mark; YOLO stays on", async () => {
    await openGoal("overview", {
      goal: {
        yolo: {
          since: AT,
          by: "chat",
          fallbackProblem: "Pi is not installed on this machine.",
        },
      },
    });
    expect(toggle().checked).toBe(true);
    expect(text(section())).toContain(", turned on in the chat. Nothing");
    expect(text(section()?.querySelector(".problem"))).toBe(
      "The fallback main agent cannot stand in now: Pi is not installed on this machine. YOLO mode stays on, and the main agent goes on alone.",
    );
    expect(marks()).toEqual(["YOLO · no fallback"]);
    expect(
      document.querySelector("[data-yolo]")?.getAttribute("title"),
    ).toContain("Pi is not installed on this machine.");
  });

  test("an ended goal has no switch, and keeps the list", async () => {
    await openGoal("overview", {
      goal: { status: "completed_met", endedAt: AT, endedBy: "planner" },
      decisions: [decision({ decisionId: "d1", overrule: null })],
    });
    expect(section()).toBeNull();
    expect(text(document.querySelector(".decided"))).toContain(
      "Approved an intent",
    );
    expect(all(".decided .row button").length).toBe(0);
  });
});

describe("Prepare in chat", () => {
  test("opens the goal chat with the message in the box, sends nothing and turns nothing on", async () => {
    const { app, fake } = await openGoal("overview", {
      prepare: (server) => {
        server.onGoalConversation = (_b, targetId, goalId) =>
          ok(goalConversationView({ targetId, goalId }));
      },
    });
    await flip();
    await push("Prepare in chat", dialog());
    expect(app.openGoalTab).toBe("chat");
    expect(app.goalMessage).toBe(PREPARE_YOLO_MESSAGE);
    const box = document.getElementById("goal-message") as HTMLTextAreaElement;
    expect(box.value).toBe(PREPARE_YOLO_MESSAGE);
    expect(document.activeElement?.id).toBe("goal-message");
    expect(calls(fake, "setGoalYolo").length).toBe(0);
    expect(calls(fake, "messageGoalAgent").length).toBe(0);
    expect(dialog()).toBeNull();
  });

  test("what was being written stays under it; asked twice, the message is there once", async () => {
    const { app } = await openGoal("overview");
    app.goalMessage = "Also try the admin page.";
    app.prepareYolo();
    expect(app.goalMessage).toBe(
      `${PREPARE_YOLO_MESSAGE}\n\nAlso try the admin page.`,
    );
    app.prepareYolo();
    expect(app.goalMessage).toBe(
      `${PREPARE_YOLO_MESSAGE}\n\nAlso try the admin page.`,
    );
  });
});

const ROWS: readonly WaitingDecisionView[] = [
  decision({
    decisionId: "d8",
    kind: "report_waiting",
    subjectId: "rpt_1",
    decision: "unchecked",
    agent: "bit",
    roundId: null,
    roundNumber: null,
    about: "Bob's invoice is readable.",
    reason: "bit could not check it: the reviewer gave no verdict.",
    overrule: "check_it",
  }),
  decision({
    decisionId: "d7",
    kind: "constraint",
    subjectId: "con_1",
    intentId: null,
    decision: "approve",
    agent: "butler",
    about: "Send at most 5 requests a second.",
    reason: "The policy page says so.",
    overrule: "retire_constraint",
  }),
  decision({
    decisionId: "d6",
    kind: "constraint",
    subjectId: "con_2",
    intentId: null,
    decision: "reject",
    agent: "butler",
    about: "Never log in.",
    reason: "No page says so.",
    overrule: "approve_constraint",
  }),
  decision({
    decisionId: "d5",
    kind: "planner_question",
    subjectId: "pq_1",
    intentId: null,
    decision: "answer",
    answer: "Use alice; bob is the victim.",
    about: "Which account may workers change?",
    reason: "The facts name both.",
    overrule: "change_answer",
  }),
  decision({
    decisionId: "d4",
    kind: "side_quest",
    subjectId: "int_2",
    intentId: "int_2",
    decision: "decline",
    agent: "fallback",
    about: "Does the blog leak drafts?",
    reason: "It leads away from the goal.",
    overrule: "reopen_intent",
  }),
  decision({
    decisionId: "d3",
    kind: "outcome_unknown",
    subjectId: "int_3",
    intentId: "int_3",
    decision: "resume",
    about: "Is the coupon reusable?",
    overrule: null,
    overruledAt: AT + 60_000,
  }),
  decision({ decisionId: "d2" }),
];

const row = (id: string): HTMLElement => {
  const found = document.getElementById(`decided-${id}`);
  if (found === null) throw new Error(`no row ${id}`);
  return found;
};

describe("what was decided for you", () => {
  test("newest first: what, about what, why, by whom, and one thing that overrules it", async () => {
    await openGoal("overview", { goal: { yolo: ON }, decisions: ROWS });
    expect(all(".decided .what").map(text)).toEqual([
      "Left a report unchecked",
      "Approved a constraint",
      "Rejected a constraint",
      "Answered the planner's question",
      "Declined a side-quest",
      "Resumed an intent whose outcome was unknown",
      "Approved an intent",
    ]);
    expect(
      all(".decided .meta").map((each) => text(each).replace(/ · [^·]*$/u, "")),
    ).toEqual([
      "bit",
      "Butler · round 4",
      "Butler · round 4",
      "Main agent · round 4",
      "Fallback main agent · round 4",
      "Main agent · round 4",
      "Main agent · round 4",
    ]);
    expect(
      all(".decided .side").map((each) =>
        text(each).replace(/you · .*$/u, "you"),
      ),
    ).toEqual([
      "Check it on the intent",
      "Retire it in Constraints",
      "Approve it",
      "Change the answer",
      "Reopen intent",
      "Overruled by you",
      "Reject intent…",
    ]);
    expect(text(row("d5").querySelector(".answer"))).toBe(
      "Use alice; bob is the victim.",
    );
    expect(text(row("d7").querySelector(".why"))).toBe(
      "The policy page says so.",
    );
    expect(link(row("d8"), "Check it on the intent")).toBe(
      "/t/acme-corp/goals/goal_1/intents/int_1",
    );
    expect(link(row("d7"), "Retire it in Constraints")).toBe(
      pathOf(constraintPlace("acme-corp", "con_1")),
    );
    expect(link(row("d4"), "Does the blog leak drafts?")).toBe(
      "/t/acme-corp/goals/goal_1/intents/int_2",
    );
    expect(link(row("d2"), "round 4")).toBe(
      "/t/acme-corp/goals/goal_1/planner?round=rnd_4",
    );
  });

  test("Reopen, Approve it and Change the answer each send the act its own page sends", async () => {
    const { app, fake } = await openGoal("overview", {
      goal: { yolo: ON },
      decisions: ROWS,
      intents: [
        intentView({ intentId: "int_2", goalId: "goal_1", status: "rejected" }),
      ],
    });
    const reads = calls(fake, "goalDecisions").length;
    await push("Reopen intent", row("d4"));
    expect(calls(fake, "reopenIntent").map((call) => call.args[2])).toEqual([
      "int_2",
    ]);
    expect(calls(fake, "goalDecisions").length).toBe(reads + 1);
    await push("Approve it", row("d6"));
    expect(
      calls(fake, "approveConstraint").map((call) => call.args[2]),
    ).toEqual(["con_2"]);
    await push("Change the answer", row("d5"));
    expect(
      calls(fake, "answerPlannerQuestion").map((call) => call.args[3]),
    ).toEqual(["pq_1"]);
    expect(app.openGoalTab).toBe("chat");
  });

  test("Reject intent… asks for the reason in the intent's own dialog", async () => {
    const { fake } = await openGoal("overview", {
      goal: { yolo: ON },
      decisions: ROWS,
      intents: [
        intentView({ intentId: "int_1", goalId: "goal_1", status: "open" }),
      ],
    });
    await push("Reject intent…", row("d2"));
    expect(text(dialog())).toContain("Reject this intent?");
    const box = document.getElementById(
      "intent-dialog-text",
    ) as HTMLTextAreaElement;
    box.value = "bob is a real customer";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    await push("Reject intent", dialog());
    expect(calls(fake, "rejectIntent").length).toBe(1);
  });

  test("a refused act says why on its own row", async () => {
    await openGoal("overview", {
      goal: { yolo: ON },
      decisions: ROWS,
      prepare: (fake) => {
        fake.onReopenIntent = () => unreachable("connection refused");
      },
    });
    await push("Reopen intent", row("d4"));
    expect(all('.decided [role="alert"]').map(text)).toEqual([
      "No server answered at this address.",
    ]);
    expect(text(row("d4").querySelector('[role="alert"]'))).not.toBe("");
  });

  test("an unchecked one the operator checked since is not called overruled", async () => {
    await openGoal("overview", {
      goal: { yolo: ON },
      decisions: [
        decision({
          decisionId: "d1",
          kind: "triage_pending",
          decision: "unchecked",
          agent: "bit",
          overrule: null,
          overruledAt: AT,
        }),
      ],
    });
    expect(text(row("d1"))).toContain("Left a positive unchecked");
    expect(text(row("d1").querySelector(".overruled"))).toStartWith(
      "Checked since",
    );
  });

  test("a long list shows eight, then all of them", async () => {
    await openGoal("overview", {
      goal: { yolo: ON },
      decisions: Array.from({ length: 11 }, (_, index) =>
        decision({ decisionId: `d${String(index)}` }),
      ),
    });
    expect(all(".decided .row").length).toBe(8);
    await push("Show all 11");
    expect(all(".decided .row").length).toBe(11);
    await push("Show fewer");
    expect(all(".decided .row").length).toBe(8);
  });

  test("the list of a goal that was left meanwhile is not shown on the one opened since", async () => {
    let answer: (() => void) | undefined;
    const at = { goalId: "goal_1" };
    const state = new YoloState({
      get openGoalId() {
        return at.goalId;
      },
      viewTargetId: "t",
      serverUrl: "",
      client: {
        goalDecisions: () =>
          new Promise((resolve) => {
            answer = () =>
              resolve(ok({ decisions: [decision({ decisionId: "wd_1" })] }));
          }),
      },
    } as never);
    const read = state.load("goal_1");
    at.goalId = "goal_2";
    answer?.();
    await read;
    expect(state.decisions.length).toBe(0);
    // Read while its goal is open, it is.
    at.goalId = "goal_1";
    const again = state.load("goal_1");
    answer?.();
    await again;
    expect(state.decisions.length).toBe(1);
  });

  test("a record that can have added one reads the list again; on a goal never in YOLO mode, none does", async () => {
    const { fake } = await openGoal("overview", { goal: { yolo: ON } });
    const watch = fake.watches.at(-1);
    watch?.send(liveCursor());
    await settle();
    const before = calls(fake, "goalDecisions").length;
    fake.onGoalDecisions = () =>
      ok({ decisions: [decision({ decisionId: "d1" })] });
    watch?.send(
      liveItem({
        id: "record:1",
        kind: "plan.round.settled",
        goalId: "goal_1",
      }),
    );
    for (let index = 0; index < 4; index += 1) await settle();
    expect(calls(fake, "goalDecisions").length).toBe(before + 1);
    expect(all(".decided .row").length).toBe(1);
    // Turned on in the chat, or in another tab: the goal is read again.
    const goals = calls(fake, "goal").length;
    watch?.send(
      liveItem({
        id: "record:2",
        kind: "record.other",
        goalId: "goal_1",
        goalYolo: { goalId: "goal_1", on: false },
      }),
    );
    for (let index = 0; index < 4; index += 1) await settle();
    expect(calls(fake, "goal").length).toBeGreaterThan(goals);
    mounted.splice(0).forEach((each) => each.destroy());

    const other = await openGoal("overview");
    const second = other.fake.watches.at(-1);
    second?.send(liveCursor());
    await settle();
    const read = calls(other.fake, "goalDecisions").length;
    second?.send(
      liveItem({
        id: "record:3",
        kind: "plan.round.settled",
        goalId: "goal_1",
      }),
    );
    for (let index = 0; index < 4; index += 1) await settle();
    expect(calls(other.fake, "goalDecisions").length).toBe(read);
  });

  test("a round's details list what it decided, in the order it did, and lead to Overview", async () => {
    await openGoal("planner", {
      goal: { yolo: ON },
      decisions: ROWS,
      rounds: [
        planRoundView({ roundId: "rnd_4", goalId: "goal_1", number: 4 }),
      ],
    });
    await push("Details");
    const part = document.querySelector('[data-part="round-decided"]');
    expect(all("li", part ?? document).map(text)).toEqual([
      "Approved an intent: Can alice read bob's order? Main agent",
      "Resumed an intent whose outcome was unknown: Is the coupon reusable? Main agent · overruled by you",
      "Declined a side-quest: Does the blog leak drafts? Fallback main agent",
      "Answered the planner's question: Which account may workers change? Main agent",
      "Rejected a constraint: Never log in. Butler",
      "Approved a constraint: Send at most 5 requests a second. Butler",
    ]);
    expect(link(part, "Why, and what overrules each, on Overview")).toBe(
      "/t/acme-corp/goals/goal_1",
    );
  });
});

const ASKS: PendingQuestion = {
  questionId: "yolo_1",
  harnessSessionId: "ses_goal",
  tag: "yolo",
  fields: [
    {
      key: "yolo_mode",
      header: "YOLO mode",
      question:
        "Turn on YOLO mode for this goal? It then runs without asking you anything.",
      kind: "one",
      options: [
        { label: "Turn on", description: "From the next round on." },
        { label: "Not yet", description: "The goal goes on as it is." },
      ],
      custom: true,
      required: true,
    },
  ],
  askedAt: AT,
  answerability: "live",
  attemptId: null,
  roundId: null,
  goalId: "goal_1",
  importId: null,
};

describe("the goal agent's question", () => {
  const openChat = (): Promise<{ app: App; fake: FakeServer }> =>
    openGoal("chat", {
      prepare: (fake) => {
        fake.onGoalSessions = (_b, _t, goalId) =>
          ok({
            goalId,
            sessions: [
              {
                goalSessionId: "goal_1",
                goalId: "goal_1",
                title: null,
                state: "idle",
                live: true,
                harnessSessionId: "ses_goal",
                harnessInstanceId: "claude-code",
                model: "claude-haiku-4-5",
                openedAt: AT,
                lastActiveAt: AT,
                endedAt: null,
                pendingCritical: 0,
                fullAccess: true,
              },
            ],
          });
        fake.onGoalConversation = (_b, targetId, goalId) =>
          ok(
            goalConversationView({
              targetId,
              goalId,
              source: "harness",
              live: true,
              harnessSessionId: "ses_goal",
              question: ASKS,
            }),
          );
      },
    });
  const answer = async (fake: FakeServer, label: string): Promise<void> => {
    fake.onGoalConversation = (_b, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          source: "harness",
          live: true,
          harnessSessionId: "ses_goal",
          question: null,
        }),
      );
    const option = all(".question-dock .option").find((each) =>
      text(each).includes(label),
    );
    click(option as HTMLElement);
    await settle();
    const send = all(".question-dock button").find((each) =>
      text(each).startsWith("Send"),
    );
    click(send as HTMLElement);
    for (let index = 0; index < 5; index += 1) await settle();
  };

  test("is shown as a critical action is, under its own name; Turn on answers it, and the goal is read again", async () => {
    const { fake } = await openChat();
    const dock = document.querySelector(".question-dock");
    expect(text(dock?.querySelector(".counter"))).toBe(
      "The goal agent asks to turn on YOLO mode",
    );
    expect(text(dock?.querySelector(".tag.critical"))).toBe("YOLO mode");
    // Its header repeats the mark, as a critical action's does.
    expect(dock?.querySelector(".header-name") === null).toBe(true);
    fake.onGoal = () => ok(goalView({ goalId: "goal_1", yolo: ON }));
    await answer(fake, "Turn on");
    expect(calls(fake, "answerGoalQuestion").at(-1)?.args[4]).toEqual({
      yolo_mode: ["Turn on"],
    });
    expect(marks()).toEqual(["YOLO"]);
  });

  test("a check that failed at Turn on is said under the message box", async () => {
    const { fake } = await openChat();
    fake.onAnswerGoalQuestion = (_b, _t, _g, questionId) =>
      ok({
        questionId,
        settled: "answered",
        notice:
          "YOLO mode was not turned on: this goal has no fallback main agent.",
      });
    await answer(fake, "Turn on");
    expect(text()).toContain(
      "YOLO mode was not turned on: this goal has no fallback main agent.",
    );
    expect(marks()).toEqual([]);
  });

  test("a click outside or Escape does not turn it on", async () => {
    const { fake } = await openChat();
    document.querySelector<HTMLElement>(".question-dock")?.focus();
    pressKey("Escape");
    for (let index = 0; index < 4; index += 1) await settle();
    expect(calls(fake, "answerGoalQuestion").length).toBe(0);
  });
});

const question = (over: Partial<PlannerQuestionView>): PlannerQuestionView => ({
  questionId: "pq_1",
  goalId: "goal_1",
  number: 1,
  question: "Which account may workers change?",
  suggestedAnswers: [],
  why: "",
  intentIds: [],
  roundId: "rnd_3",
  roundNumber: 3,
  stage: 1,
  askedAt: AT,
  state: "open",
  answer: null,
  earlierAnswers: [],
  ...over,
});

describe("what the other pages say", () => {
  test("the planner's questions: who answered, who dropped, and that the next round decides the rest", async () => {
    await openGoal("overview", {
      goal: { yolo: ON },
      questions: [
        question({}),
        question({
          questionId: "pq_2",
          number: 2,
          state: "answered",
          answer: {
            answer: "Use alice.",
            confirmedBy: "main",
            roundNumber: 4,
            harnessSessionId: null,
            chatTitle: null,
            answeredAt: AT,
            reopenedAt: null,
          },
        }),
        question({ questionId: "pq_3", number: 3, state: "withdrawn" }),
        question({ questionId: "pq_4", number: 4, state: "withdrawn" }),
      ],
      decisions: [
        decision({
          decisionId: "d1",
          kind: "planner_question",
          subjectId: "pq_3",
          intentId: null,
          decision: "decline",
          overrule: "change_answer",
        }),
      ],
    });
    // Nothing was answered, so its button does not say "change".
    expect(text(row("d1").querySelector(".side"))).toBe("Answer it");
    const channel = document
      .getElementById("planner-questions")
      ?.closest("section");
    expect(text(channel)).toContain(
      "YOLO mode: the next round decides what you do not answer",
    );
    await push("1 answered · 2 dismissed", channel);
    const answered = all(".row.answered", channel ?? document).map(text);
    expect(answered[0]).toContain(
      "Use alice. answered by the main agent of round 4, for you ·",
    );
    expect(answered[0]).not.toContain("via");
    expect(answered[1]).toContain("dropped by the main agent, for you:");
    expect(answered[2]).toContain("dismissed by you:");
  });

  test("a proposal: the next round decides it; declined by an agent, it says which", async () => {
    const proposed = intentView({
      intentId: "int_1",
      goalId: "goal_1",
      status: "proposed",
    });
    const declined = intentView({
      intentId: "int_2",
      goalId: "goal_1",
      question: "Does the blog leak drafts?",
      status: "rejected",
      rejection: {
        reason: "It leads away from the goal.",
        at: AT,
        from: "proposed",
        by: { agent: "fallback", roundId: "rnd_4" },
      },
    });
    const { app } = await openGoal("intents", {
      goal: { yolo: ON },
      intents: [proposed, declined],
    });
    app.intentExpanded = "int_1";
    for (let index = 0; index < 3; index += 1) await settle();
    expect(text()).toContain(
      "The planner decides it YOLO mode is on: the next round decides it, unless you do first.",
    );
    expect(text()).not.toContain("Waiting for your approval");
    app.intentExpanded = "int_2";
    for (let index = 0; index < 3; index += 1) await settle();
    expect(text()).toContain("Declined by the fallback main agent · not to be");
    expect(text()).not.toContain("by you");
  });

  test("a positive left unchecked holds nothing back and can still be checked; its row says so", async () => {
    const { app, fake } = await openGoal("intents", {
      goal: { yolo: ON },
      intents: [
        intentView({
          intentId: "int_1",
          goalId: "goal_1",
          status: "completed_inconclusive",
          triageUnchecked: [triageView({ triageId: "tri_1", uncheckedAt: AT })],
          attempts: 1,
          attemptList: [
            {
              attemptId: "att_1",
              number: 1,
              status: "succeeded",
              chainIndex: 0,
              pill: { harness: null, model: "m", thinking: null },
              definitionId: "worker",
              harnessSessionId: "ses_1",
              startedAt: AT,
              endedAt: AT + 60_000,
              result: "inconclusive",
              observationCount: 1,
              conditions: "",
              handoff: null,
              stop: null,
              failure: null,
              resumedFrom: null,
              startRefusal: null,
              steers: [],
              goalMessages: [],
              criticalRequests: [],
              triage: [triageView({ triageId: "tri_1", uncheckedAt: AT })],
            },
          ],
        }),
      ],
    });
    app.intentExpanded = "int_1";
    for (let index = 0; index < 3; index += 1) await settle();
    const card = document.querySelector('[data-triage="tri_1"]');
    expect(text(card?.querySelector(".head"))).toBe(
      "Left unchecked · obs_000231_att-2 could not be checked · holds nothing back No proxy access",
    );
    expect(text(card?.querySelector(".why"))).toBe(
      "bit could not check it, and in YOLO mode it does not wait for you. No finding rests on this positive and it cannot end the goal until you check it here.",
    );
    expect(all(".triage-chip").map(text)).toEqual(["Unchecked"]);
    await push("Re-triage", card);
    expect(calls(fake, "retriage").length).toBe(1);
  });

  test("the settings: the approval switch does not count while it is on", async () => {
    await openGoal("settings", { goal: { yolo: ON } });
    expect(text(document.querySelector('[data-part="yolo-approval"]'))).toBe(
      "Off for as long as YOLO mode is on. What is set here counts again once you turn it off.",
    );
    mounted.splice(0).forEach((each) => each.destroy());
    await openGoal("settings");
    expect(document.querySelector('[data-part="yolo-approval"]') === null).toBe(
      true,
    );
  });

  test("bit's own pause is bit's: on Overview, in the round's first line and under Needs you", async () => {
    const pause = {
      ...GOAL_PAUSED.pause,
      agent: "bit" as const,
      reason: "Three rounds in a row were stopped by a safety filter.",
      constraint: null,
    };
    await openGoal("overview", {
      goal: { status: "paused", yolo: ON, pausedByPlanner: pause },
    });
    expect(text(document.querySelector('[data-part="paused-by"]'))).toStartWith(
      "Paused by bit Round 7 ·",
    );
    mounted.splice(0).forEach((each) => each.destroy());

    const fake = new FakeServer();
    fake.needsYouList = {
      items: [{ ...GOAL_PAUSED, pause }],
      goals: [],
      runningWorkers: 0,
    };
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    app.toSection("needs-you");
    await settle();
    mounted.push(mountInto(NeedsYou, { app }));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(text()).toContain("bit paused the goal");
    expect(text()).not.toContain("The bit");
  });

  test("the Goals list has the mark on a goal in YOLO mode alone", async () => {
    const fake = new FakeServer();
    fake.onGoals = () =>
      ok({
        goals: [
          goalView({ goalId: "goal_1", title: "One", yolo: ON }),
          goalView({ goalId: "goal_2", title: "Two" }),
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    app.toSection("goals");
    await settle();
    mounted.push(mountInto(Target, { app }));
    for (let index = 0; index < 3; index += 1) await settle();
    expect(
      all("tr.row").map((each) => [
        text(each.querySelector(".title")),
        all("[data-yolo]", each).map(text).join(),
      ]),
    ).toEqual([
      ["One", "YOLO"],
      ["Two", ""],
    ]);
  });
});
