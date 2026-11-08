/**
 * Goal-loop slice 4b in a DOM: Overview's Questions from the planner and Notes to the planner
 * (A9 H1, H1e), the Planner tab's round notes and footer (H3), the goal chat's note card and
 * question dock (H2e), the goal switcher's question count, and Plan next keeping focus when a
 * round started elsewhere disables it (slice 4a review 3, 4c).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  GoalPlannerChannelsView,
  GoalView,
  PendingQuestion,
  PlanRoundView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalConversationView,
  goalView,
  intentView,
  liveItem,
  ok,
  planRoundView,
  runningRound,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const byLabel = (label: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (found === null) throw new Error(`no control labelled "${label}"`);
  return found;
};

const button = (label: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>("button")].find((each) =>
    text(each).startsWith(label),
  );
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};

const AT = 1_700_000_000_000;

const CHANNELS: GoalPlannerChannelsView = {
  goalId: "goal_1",
  questions: [
    {
      questionId: "pq_2",
      goalId: "goal_1",
      number: 2,
      question: "Is account B a test account that workers may change?",
      suggestedAnswers: ["Test account · changes allowed", "Real customer"],
      why: "Two drafts would change its invoices.",
      intentIds: [],
      roundId: "rnd_5",
      roundNumber: 5,
      stage: 3,
      askedAt: AT,
      state: "open",
      answer: null,
      earlierAnswers: [],
    },
    {
      questionId: "pq_1",
      goalId: "goal_1",
      number: 1,
      question: "Are the v1 routes in scope?",
      suggestedAnswers: [],
      why: "",
      intentIds: [],
      roundId: "rnd_2",
      roundNumber: 2,
      stage: 1,
      askedAt: AT,
      state: "answered",
      answer: {
        answer: "Only v2.",
        confirmedBy: "operator",
        harnessSessionId: "ses_goal",
        answeredAt: AT + 10,
        reopenedAt: null,
      },
      earlierAnswers: [],
    },
  ],
  notes: [
    {
      noteId: "pn_3",
      goalId: "goal_1",
      number: 3,
      text: "Test whether the export route takes the account from the header.",
      intentIds: [],
      harnessSessionId: "ses_goal",
      sentAt: AT,
      state: "waiting",
      resolution: null,
      rounds: [{ roundId: "rnd_2", roundNumber: 2 }],
    },
    {
      noteId: "pn_2",
      goalId: "goal_1",
      number: 2,
      text: "Try the admin page with the account in the body.",
      intentIds: [],
      harnessSessionId: "ses_goal",
      sentAt: AT,
      state: "adopted",
      resolution: {
        outcome: "adopted",
        reason: "",
        intentIds: ["int_1"],
        roundId: "rnd_2",
        roundNumber: 2,
        resolvedAt: AT,
      },
      rounds: [{ roundId: "rnd_2", roundNumber: 2 }],
    },
    {
      noteId: "pn_1",
      goalId: "goal_1",
      number: 1,
      text: "Check deleted accounts through the export route.",
      intentIds: [],
      harnessSessionId: null,
      sentAt: AT,
      state: "declined",
      resolution: {
        outcome: "declined",
        reason: "Deleted accounts are out of scope.",
        intentIds: [],
        roundId: "rnd_1",
        roundNumber: 1,
        resolvedAt: AT,
      },
      rounds: [{ roundId: "rnd_1", roundNumber: 1 }],
    },
  ],
};

/** Round 2 settled having taken notes #2 and #3, resolving only #2. */
const ROUND: PlanRoundView = planRoundView({
  roundId: "rnd_2",
  number: 2,
  status: "interrupted",
  notes: [
    { noteId: "pn_2", number: 2, state: "adopted", resolvedHere: true },
    { noteId: "pn_3", number: 3, state: "waiting", resolvedHere: false },
  ],
});

const DOCKED: PendingQuestion = {
  questionId: "toolu_note",
  harnessSessionId: "ses_goal",
  fields: [
    {
      key: "Send this note to the planner?",
      header: "Note",
      question:
        "Send this note to the planner? “Test the export route's account header.”",
      kind: "one",
      options: [
        { label: "Send note", description: "Send it as written." },
        { label: "Edit first", description: "Put it in the composer." },
      ],
      custom: true,
      required: false,
    },
  ],
  askedAt: AT,
  answerability: "live",
  attemptId: null,
  roundId: null,
  goalId: "goal_1",
  importId: null,
};

const openGoal = async (
  tab: "overview" | "planner" | "chat",
  over: {
    readonly goal?: GoalView;
    readonly channels?: GoalPlannerChannelsView;
    readonly rounds?: readonly PlanRoundView[];
    readonly conversation?: Parameters<typeof goalConversationView>[0];
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const goal =
    over.goal ??
    goalView({
      goalId: "goal_1",
      openPlannerQuestions: 1,
      attention: { needed: true, reasons: ["planner_questions"] },
    });
  const fake = new FakeServer();
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "int_1",
          question: "Does the admin page accept an account in the body?",
        }),
      ],
    });
  fake.onPlannerChannels = () => ok(over.channels ?? CHANNELS);
  fake.onGoalRounds = () => ok({ rounds: [...(over.rounds ?? [ROUND])] });
  fake.onGoalConversation = (_b, targetId, goalId) =>
    ok(goalConversationView({ targetId, goalId, ...over.conversation }));
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", tab);
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

describe("Overview's Questions from the planner (H1, H1e)", () => {
  test("an open question shows who asked, its suggested answers and Answer; answered ones fold", async () => {
    await openGoal("overview");
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).toContain("Questions from the planner");
    expect(text(section)).toContain("1 open");
    expect(text(section)).toContain("The planner carries on while they wait");
    expect(text(section)).toContain(
      "Is account B a test account that workers may change?",
    );
    expect(text(section)).toContain("Planner · round 5");
    expect(text(section)).toContain("Test account · changes allowed");
    expect(text(section)).toContain("Answer");
    // The answered one is folded under its count until opened.
    expect(text(section)).not.toContain("Only v2.");
    click(button("1 answered", section ?? document));
    await settle();
    expect(text(section)).toContain("Only v2.");
    expect(text(section)).toContain("confirmed by you");
    expect(text(section)).toContain("via goal chat");
    expect(byLabel("Reopen question 1").textContent).toContain("Reopen");
  });

  test("Answer asks the server and goes to Chat, where the click is the operator's turn", async () => {
    const { app, fake } = await openGoal("overview");
    click(byLabel("Answer question 2"));
    await settle();
    await settle();
    const calls = fake.calls.filter(
      (each) => each.method === "answerPlannerQuestion",
    );
    expect(calls.map((each) => String(each.args[3]))).toEqual(["pq_2"]);
    expect(app.openGoalTab).toBe("chat");
    expect(app.goalTurns.map((turn) => turn.text)).toEqual([
      "Answer the planner's question #2: “Is account B a test account that workers may change?”",
    ]);
  });

  test("Reopen asks the server for the answered question, then focuses its Answer; the empty fold goes", async () => {
    const { fake } = await openGoal("overview");
    fake.onReopenPlannerQuestion = () =>
      ok({
        ...CHANNELS,
        questions: CHANNELS.questions.map((question) =>
          question.questionId === "pq_1"
            ? {
                ...question,
                state: "open" as const,
                answer: null,
                earlierAnswers:
                  question.answer === null ? [] : [question.answer],
              }
            : question,
        ),
      });
    click(button("1 answered"));
    await settle();
    click(byLabel("Reopen question 1"));
    await settle();
    expect(
      fake.calls
        .filter((each) => each.method === "reopenPlannerQuestion")
        .map((each) => String(each.args[3])),
    ).toEqual(["pq_1"]);
    await settle();
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Answer question 1",
    );
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).not.toContain("Answered ");
    expect(text(section)).toContain("Reopened · answered before: “Only v2.”");
  });

  test("with none open, the card is one line", async () => {
    await openGoal("overview", {
      channels: {
        ...CHANNELS,
        questions: CHANNELS.questions.filter(
          (question) => question.state === "answered",
        ),
      },
    });
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).toContain("No open questions · 1 answered");
    expect(text(section)).not.toMatch(/\d+ open/);
  });
});

describe("Overview's Notes to the planner (H1)", () => {
  test("a waiting note never promises a round; resolved ones fold and say what became of them", async () => {
    await openGoal("overview");
    const section = document.querySelector(
      'section[aria-labelledby="planner-notes"]',
    );
    expect(text(section)).toContain("1 waiting");
    expect(text(section)).toContain(
      "Sent from Chat · the planner resolves each one",
    );
    expect(text(section)).toContain(
      "#3 Test whether the export route takes the account from the header.",
    );
    expect(text(section)).toContain(
      "Waiting for the next round — start one with Plan next",
    );
    expect(text(section)).not.toContain("Adopted");
    click(button("2 resolved", section ?? document));
    await settle();
    expect(text(section)).toContain(
      "Adopted → Does the admin page accept an account in the body?",
    );
    expect(text(section)).toContain(
      "Declined “Deleted accounts are out of scope.” · round 1",
    );
  });
});

describe("the Planner tab's notes (H3)", () => {
  test("the round names the notes it took, each linking to Overview, and says which went on; the footer points to notes", async () => {
    const { app } = await openGoal("planner");
    const notes = document.querySelector(".round-notes");
    expect(text(notes)).toBe("notes: #2, #3");
    expect(text(document.querySelector(".carried"))).toBe(
      "Note #3 was not resolved in this round and went on to the next round, where it waits to be resolved.",
    );
    expect(text(document.querySelector(".footer"))).toBe(
      "The planner can't be prompted. To give it an idea, send a note from Chat.",
    );
    click(button("#3", notes ?? document));
    await settle();
    await settle();
    expect(app.openGoalTab).toBe("overview");
    expect(document.activeElement?.id).toBe("planner-note-3");
  });
});

describe("the goal chat (H2e)", () => {
  test("a note sent shows as a card linking to it on Overview", async () => {
    const { app } = await openGoal("chat", {
      conversation: {
        source: "harness",
        live: true,
        harnessSessionId: "ses_goal",
        items: [
          liveItem({
            id: "record:evt-9",
            kind: "plan.note.sent",
            attemptId: null,
            goalId: "goal_1",
            headline: "Note #3 · waiting for the next round",
            body: "Test whether the export route takes the account from the header.",
            outcome: "waiting",
          }),
        ],
      },
    });
    const card = document.querySelector(".note-card");
    expect(text(card)).toContain("Note #3 · waiting for the next round");
    expect(text(card)).toContain(
      "Test whether the export route takes the account from the header.",
    );
    expect(text(card)).toContain(
      "Waiting for the next round — start one with Plan next.",
    );
    click(byLabel("Note #3 on Overview"));
    await settle();
    await settle();
    expect(app.openGoalTab).toBe("overview");
  });

  test("a question the goal agent waits on takes the box's slot, and Edit first gives the box the note", async () => {
    const { app, fake } = await openGoal("chat", {
      conversation: {
        source: "harness",
        live: true,
        harnessSessionId: "ses_goal",
        question: DOCKED,
      },
    });
    expect(text(document.querySelector(".question-dock"))).toContain(
      "Send this note to the planner?",
    );
    expect(document.getElementById("goal-message")).toBeNull();
    await app.answerGoalQuestion({
      "Send this note to the planner?": ["Edit first"],
    });
    await settle();
    expect(
      fake.calls
        .filter((each) => each.method === "answerGoalQuestion")
        .map((each) => String(each.args[3])),
    ).toEqual(["toolu_note"]);
    const box = document.getElementById(
      "goal-message",
    ) as HTMLTextAreaElement | null;
    expect(box?.value).toBe("Test the export route's account header.");
  });

  test("Send note does not touch the box", async () => {
    const { app } = await openGoal("chat", {
      conversation: { live: true, question: DOCKED },
    });
    await app.answerGoalQuestion({
      "Send this note to the planner?": ["Send note"],
    });
    await settle();
    expect(app.goalMessage).toBe("");
  });
});

describe("the goal's question count", () => {
  test("the goal switcher says how many planner questions wait", async () => {
    await openGoal("overview");
    expect(
      byLabel("needs your attention · 1 question").getAttribute("title"),
    ).toBe("Needs your attention · 1 question");
  });
});

describe("Plan next under focus, disabled by a round started elsewhere (4c)", () => {
  test("focus moves to the running round's entry, never the page", async () => {
    const running = planRoundView({
      roundId: "rnd_9",
      number: 3,
      status: "running",
      endedAt: null,
    });
    const { app, fake } = await openGoal("planner", {
      goal: goalView({ goalId: "goal_1" }),
      rounds: [ROUND],
    });
    button("Plan next").focus();
    expect(text(document.activeElement)).toContain("Plan next");
    // Another tab opened round 3: the live feed brings it, and Plan next is disabled.
    fake.onGoalRounds = () => ok({ rounds: [running, ROUND] });
    fake.onRounds = () =>
      ok([runningRound({ roundId: "rnd_9", goalId: "goal_1" })]);
    await app.loadPlanRounds("goal_1");
    await app.loadRunningRounds();
    await settle();
    await settle();
    expect(document.activeElement?.getAttribute("data-round-id")).toBe("rnd_9");
  });
});
