/**
 * Goal-loop slice 4b in a DOM: Overview's Questions from the planner and Notes to the planner
 * (A9 H1, H1e), the Planner tab's round notes (H3, A25), the goal chat's note card and
 * question dock (H2e), the goal switcher's question count, and Plan next keeping focus when a
 * round started elsewhere disables it (slice 4a review 3, 4c).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { PlannerQuestionRefused } from "@bit/contracts";
import type {
  GoalPlannerChannelsView,
  GoalSessionView,
  GoalView,
  PendingQuestion,
  PlannerNoteView,
  PlanRoundView,
} from "@bit/contracts";

import {
  App,
  GOAL_CHAT_OPENING_RETRY_MS,
  GOAL_CHAT_OPENING_TRIES,
} from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalConversationView,
  goalNeeds,
  goalTurnAccepted,
  goalView,
  intentView,
  liveItem,
  ok,
  planRoundView,
  refused,
  replayItem,
  runningRound,
  unreachable,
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
        chatTitle: "Scope chat",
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
      chatTitle: "Account header, definite answer",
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
      chatTitle: null,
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
      chatTitle: null,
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

const goalSessionView = (over: Partial<GoalSessionView>): GoalSessionView => ({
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
  ...over,
});

const openGoal = async (
  tab: "overview" | "planner" | "chat",
  over: {
    readonly goal?: GoalView;
    readonly channels?: GoalPlannerChannelsView;
    readonly rounds?: readonly PlanRoundView[];
    readonly conversation?: Parameters<typeof goalConversationView>[0];
    readonly sessions?: readonly GoalSessionView[];
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const goal =
    over.goal ??
    goalView({
      goalId: "goal_1",
      attention: goalNeeds({ planner_question: 1 }),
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
  fake.onGoalSessions = (_b, _targetId, goalId) =>
    ok({
      goalId,
      // A goal with a conversation to read has the session it is in.
      sessions: [
        ...(over.sessions ??
          (over.conversation === undefined ? [] : [goalSessionView({})])),
      ],
    });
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
    expect(text(section)).toContain("your answer");
    expect(text(section)).toContain("via goal chat “Scope chat”");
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
    // bit's line, never the operator's (fix 1, M2).
    expect(
      app.goalTurns.map((turn) => `${turn.from ?? "you"}|${turn.text}`),
    ).toEqual([
      "bit|bit asked the goal agent to answer the planner's question #2: “Is account B a test account that workers may change?”",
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

  test("a failed read keeps the section and Answer, and drops only the notes' states (4b L3)", async () => {
    const { app, fake } = await openGoal("overview");
    fake.onPlannerChannels = () =>
      unreachable(
        "ResponseError: StatusCode: non 2xx status code (500 GET http://x)",
      );
    await app.loadPlannerChannels("goal_1");
    await settle();
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).toContain(
      "Is account B a test account that workers may change?",
    );
    expect(byLabel("Answer question 2").textContent).toContain("Answer");
    expect(text(document.body)).toContain(
      "The server could not read this goal's planner questions and notes",
    );
    expect(text(document.body)).not.toContain("No server answered");
  });

  test("on an ended goal an open question takes no answer and nothing carries on (4b nits)", async () => {
    await openGoal("overview", {
      goal: goalView({
        goalId: "goal_1",
        status: "ended",
        attention: goalNeeds({ planner_question: 1 }),
      }),
    });
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).not.toContain("The planner carries on");
    expect(text(section)).toContain("The goal has ended");
    // No Answer on an ended goal; Dismiss stays, so a question nobody will answer can be
    // taken off the goal (round uata).
    expect(
      document.querySelectorAll('[aria-label="Answer question 2"]').length,
    ).toBe(0);
    expect(byLabel("Dismiss question 2").textContent).toContain("Dismiss");
  });

  test("Dismiss asks the server for that question; it leaves the open ones, focus goes to the section's heading, and the fold keeps it as dismissed (round uata, UAT item 4)", async () => {
    const { fake } = await openGoal("overview");
    fake.onDismissPlannerQuestion = () =>
      ok({
        ...CHANNELS,
        questions: CHANNELS.questions.map((question) =>
          question.questionId === "pq_2"
            ? { ...question, state: "withdrawn" as const }
            : question,
        ),
      });
    expect(byLabel("Dismiss question 2").getAttribute("title")).toContain(
      "Nothing is recorded as its answer",
    );
    click(byLabel("Dismiss question 2"));
    await settle();
    await settle();
    expect(
      fake.calls
        .filter((each) => each.method === "dismissPlannerQuestion")
        .map((each) => `${String(each.args[2])}|${String(each.args[3])}`),
    ).toEqual(["goal_1|pq_2"]);
    // Dismiss never goes to the chat: nothing is asked of the goal agent.
    expect(
      fake.calls.filter((each) => each.method === "answerPlannerQuestion"),
    ).toHaveLength(0);
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).toContain(
      "No open questions · 1 answered · 1 dismissed",
    );
    expect(
      document.querySelectorAll('[aria-label="Dismiss question 2"]').length,
    ).toBe(0);
    expect(document.activeElement?.id).toBe("planner-questions");
    // Folded with the answered one, and said to be dismissed: no answer beside it.
    expect(text(section)).not.toContain("dismissed by you");
    click(button("1 answered · 1 dismissed", section ?? document));
    await settle();
    expect(text(section)).toContain("Hide settled");
    expect(text(section)).toContain(
      "Is account B a test account that workers may change?",
    );
    expect(text(section)).toContain(
      "dismissed by you: no longer asked, no answer recorded",
    );
    expect(text(section)).toContain("Only v2.");
  });

  test("a Dismiss the server refuses says so beside the question, which stays", async () => {
    const { fake } = await openGoal("overview");
    fake.onDismissPlannerQuestion = () =>
      unreachable("TypeError: fetch failed");
    click(byLabel("Dismiss question 2"));
    await settle();
    await settle();
    const section = document.querySelector(
      'section[aria-labelledby="planner-questions"]',
    );
    expect(text(section)).toContain("so the question was not dismissed");
    expect(byLabel("Dismiss question 2").textContent).toContain("Dismiss");
    expect(byLabel("Answer question 2").textContent).toContain("Answer");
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
    // The chat by its title, never a session id (fix 1).
    expect(text(section)).toContain(
      "From goal chat “Account header, definite answer”",
    );
    expect(text(section)).not.toContain("ses_goal");
    expect(text(section)).toContain(
      "Waiting for the next round Start one with Plan next.",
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

describe("a note the butler did, and one the goal's end closed (ST3c, items 16 and 17)", () => {
  test("Overview says who did it, and keeps a closed note in view, never acted on", async () => {
    const [waiting, adopted, declined] = CHANNELS.notes as [
      PlannerNoteView,
      PlannerNoteView,
      PlannerNoteView,
    ];
    await openGoal("overview", {
      goal: goalView({ goalId: "goal_1", status: "ended", endedAt: AT + 1 }),
      channels: {
        ...CHANNELS,
        notes: [
          { ...waiting, state: "goal_ended" },
          {
            ...adopted,
            state: "done",
            resolution: { ...adopted.resolution!, outcome: "done" },
          },
          declined,
        ],
      },
    });
    const section = document.querySelector(
      'section[aria-labelledby="planner-notes"]',
    );
    expect(text(section)).toContain("1 never acted on");
    expect(text(section)).toContain(
      "#3 Test whether the export route takes the account from the header.",
    );
    expect(text(section)).toContain(
      "Never acted on The goal ended before it was acted on.",
    );
    click(button("2 resolved", section ?? document));
    await settle();
    expect(text(section)).toContain(
      "Done → Does the admin page accept an account in the body?",
    );
    expect(text(section)).toContain("round 2 · butler");
    expect(text(section)).not.toContain("round 2 · main agent");
  });
});

describe("the Planner tab's notes (H3)", () => {
  test("the round's details have the notes it took, each linking to Overview, and what became of it", async () => {
    const { app } = await openGoal("planner");
    expect(document.querySelector(".round-notes")).toBeNull();
    click(button("Details"));
    await settle();
    const notes = document.querySelector(".round-notes");
    expect(
      [...(notes?.querySelectorAll("li") ?? [])].map((each) => text(each)),
    ).toEqual([
      "#2 “Try the admin page with the account in the body.” Resolved in this round.",
      "#3 “Test whether the export route takes the account from the header.” Note #3 was not resolved in this round and went on to the next round, where it waits to be resolved.",
    ]);
    // Each link is named by its note (fix 1), not just "#3".
    expect(
      [...(notes?.querySelectorAll("button") ?? [])].map((each) =>
        each.getAttribute("aria-label"),
      ),
    ).toEqual([
      "Note #2: Try the admin page with the account in the body.",
      "Note #3: Test whether the export route takes the account from the header.",
    ]);
    click(button("#3", notes ?? document));
    await settle();
    await settle();
    expect(app.openGoalTab).toBe("overview");
    expect(document.activeElement?.id).toBe("planner-note-3");
  });
});

describe("the goal chat (H2e)", () => {
  /** The goal chat after a reload: the replay holds the note's record, nothing else. */
  const noteRecord = (number: number, body: string) =>
    liveItem({
      id: `record:evt-${String(number)}`,
      kind: "plan.note.sent",
      attemptId: null,
      goalId: "goal_1",
      headline: `Sent note #${String(number)} to the planner`,
      body,
      outcome: null,
    });
  const chatWith = (
    numbers: readonly number[],
    over: Parameters<typeof openGoal>[1] = {},
  ) =>
    openGoal("chat", {
      ...over,
      conversation: {
        source: "harness",
        live: true,
        harnessSessionId: "ses_goal",
        items: numbers.map((number) =>
          noteRecord(number, `note ${String(number)}`),
        ),
      },
    });
  const cards = () =>
    [...document.querySelectorAll(".note-card")].map((card) => text(card));

  test("a waiting note's card says so from the channels, and links to it on Overview", async () => {
    const { app } = await chatWith([3]);
    expect(cards()).toEqual([
      "record Sent note #3 to the planner Note #3 · Waiting for the next round Overview note 3 Start one with Plan next.",
    ]);
    click(byLabel("Note #3 on Overview"));
    await settle();
    await settle();
    expect(app.openGoalTab).toBe("overview");
  });

  test("an adopted note names its intents, a declined one its reason", async () => {
    await chatWith([2, 1]);
    expect(cards()).toEqual([
      "record Sent note #2 to the planner Note #2 · Adopted Overview note 2 Does the admin page accept an account in the body?",
      "record Sent note #1 to the planner Note #1 · Declined Overview note 1 “Deleted accounts are out of scope.”",
    ]);
  });

  test("a note a running round took is being resolved in that round", async () => {
    await chatWith([3], {
      rounds: [
        planRoundView({
          roundId: "rnd_2",
          number: 2,
          status: "running",
          endedAt: null,
        }),
      ],
    });
    expect(cards()[0]).toContain("Note #3 · Being resolved in round 2");
    expect(cards()[0]).not.toContain("Plan next");
  });

  test("on an ended goal Overview counts the note as never acted on, not waiting", async () => {
    await openGoal("overview", {
      goal: goalView({ goalId: "goal_1", status: "ended", endedAt: AT + 1 }),
    });
    const section = document.querySelector(
      'section[aria-labelledby="planner-notes"]',
    );
    expect(text(section)).toContain("1 never acted on");
    expect(text(section)).not.toContain("1 waiting");
    expect(text(section)).not.toContain("Plan next");
  });

  test("on an ended goal a waiting note was never acted on, and nothing promises a round", async () => {
    await chatWith([3], {
      goal: goalView({ goalId: "goal_1", status: "ended", endedAt: AT + 1 }),
    });
    expect(cards()[0]).toContain("Note #3 · Never acted on");
    expect(cards()[0]).toContain("The goal ended before it was acted on.");
    expect(cards()[0]).not.toContain("Plan next");
    expect(cards()[0]).not.toContain("Waiting");
  });

  test("on a paused goal it waits without promising a round", async () => {
    await chatWith([3], {
      goal: goalView({ goalId: "goal_1", status: "paused" }),
    });
    expect(cards()[0]).toContain("Note #3 · Waiting for the next round");
    expect(cards()[0]).not.toContain("Plan next");
  });

  test("when the channels cannot be read the card shows no state rather than a guess", async () => {
    const { fake, app } = await chatWith([3]);
    fake.onPlannerChannels = () => unreachable("down");
    await app.loadPlannerChannels("goal_1");
    await settle();
    expect(cards()).toEqual([
      "record Sent note #3 to the planner Note #3 Overview note 3",
    ]);
  });

  test("Answer's line is bit's in the chat, not the operator's, and the replay's copy replaces it", async () => {
    const line =
      "bit asked the goal agent to answer the planner's question #2: “Is account B a test account that workers may change?”";
    const { app, fake } = await openGoal("overview");
    click(byLabel("Answer question 2"));
    await settle();
    await settle();
    const rows = () =>
      [...document.querySelectorAll("li.item, li.prose, li.block")]
        .map((row) => text(row))
        .filter((row) => row.includes("bit asked"));
    expect(rows().length).toBe(1);
    expect(rows()[0]).toContain("bit");
    expect(rows()[0]).not.toMatch(/^You|activity You/);
    // A reload: the replay brings the same line back, as bit's, and the tab's copy goes.
    fake.onGoalConversation = (_b, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          source: "harness",
          live: true,
          harnessSessionId: "ses_goal",
          items: [
            liveItem({
              id: "replay:0",
              origin: "activity",
              sequence: null,
              kind: "turn.other",
              attemptId: null,
              goalId: "goal_1",
              headline: "bit",
              body: line,
              outcome: null,
            }),
          ],
        }),
      );
    await app.loadGoalConversation("goal_1");
    await settle();
    expect(rows().length).toBe(1);
    expect(
      [...document.querySelectorAll("li")].some(
        (row) => /^You/.test(text(row)) && text(row).includes("bit asked"),
      ),
    ).toBe(false);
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

  // The goal chat's half of bug-forge 4 (fix 1, L4): it tells Chat a question is docked,
  // so the log's padding becomes the dock's and the end of the transcript clears it.
  test("a docked question marks the goal chat docked, and answering it gives the box back", async () => {
    const { app } = await openGoal("chat", {
      conversation: {
        source: "harness",
        live: true,
        harnessSessionId: "ses_goal",
        question: DOCKED,
        // The thread the question follows: the dock floats over a conversation (H2d).
        items: [
          replayItem(0, "turn.operator", "Pass my idea on to the planner.", {
            goalId: "goal_1",
          }),
        ],
      },
    });
    const chat = document.querySelector(
      'section.chat[aria-label="Goal conversation"]',
    );
    expect(chat?.classList.contains("docked")).toBe(true);
    expect(
      document.querySelector(
        ".floating-composer.afloat.docked .question-dock",
      ) !== null,
    ).toBe(true);
    await app.answerGoalQuestion({
      "Send this note to the planner?": ["Edit first"],
    });
    await settle();
    expect(chat?.classList.contains("docked")).toBe(false);
    expect(document.querySelector(".floating-composer.docked")).toBeNull();
  });

  test("an answer settled with a notice shows it under the box once the dock is gone (slice 6a fix 4, F1)", async () => {
    const { app, fake } = await openGoal("chat", {
      conversation: { live: true, question: DOCKED },
    });
    const notice =
      "bit could not confirm the message reached Worker 1. It may have. Check the worker before approving it again.";
    fake.onAnswerGoalQuestion = (_baseUrl, _targetId, _goalId, questionId) =>
      ok({ questionId, settled: "answered", notice });
    await app.answerGoalQuestion({
      "Send this note to the planner?": ["Send note"],
    });
    await settle();
    expect(document.querySelector(".question-dock")).toBeNull();
    const shown = () =>
      [...document.querySelectorAll('[role="alert"]')]
        .map((each) => text(each))
        .filter((line) => line.includes("could not confirm"));
    expect(shown()).toEqual([notice]);
    // Only under the session whose answer it was (slice 6b): another session of the goal
    // does not show it, and going back does.
    const answered = app.goalChatSession ?? "";
    // The question was answered: a reload no longer docks it.
    fake.onGoalConversation = (_b, targetId, goalId) =>
      ok(goalConversationView({ targetId, goalId, live: true }));
    const listed = (goalSessionId: string) => ({
      goalSessionId,
      goalId: "goal_1",
      title: null,
      state: "idle" as const,
      live: true,
      harnessSessionId: `ses_${goalSessionId}`,
      harnessInstanceId: "claude-code",
      model: "m",
      openedAt: 100,
      lastActiveAt: 150,
      endedAt: null,
      pendingCritical: 0,
      fullAccess: true,
    });
    fake.onGoalSessions = (_b, _t, goalId) =>
      ok({ goalId, sessions: [listed(answered), listed("gas_other")] });
    await app.loadGoalSessions("goal_1");
    app.openGoalSession("gas_other");
    await settle();
    expect(app.goalChatSession).toBe("gas_other");
    expect(shown()).toEqual([]);
    app.openGoalSession(answered);
    await settle();
    expect(shown()).toEqual([notice]);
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

describe("a planner question on a goal nobody has talked to yet (round chatquestion)", () => {
  const QUESTION =
    "The planner asks: “Is account B a test account that workers may change?”";
  const ONE: GoalPlannerChannelsView = {
    ...CHANNELS,
    questions: [CHANNELS.questions[0]!],
  };
  const TWO: GoalPlannerChannelsView = {
    ...CHANNELS,
    questions: [
      {
        ...CHANNELS.questions[0]!,
        questionId: "pq_3",
        number: 3,
        question: "May workers create a second tenant?",
      },
      CHANNELS.questions[0]!,
    ],
  };
  const calls = (fake: FakeServer, method: string) =>
    fake.calls.filter((call) => call.method === method);
  /** The questions the server was asked to open a chat on. */
  const asked = (fake: FakeServer) =>
    calls(fake, "answerPlannerQuestion").map((call) => call.args[3]);
  const box = () => {
    const found = document.querySelector<HTMLTextAreaElement>("#goal-message");
    if (found === null) throw new Error("no message box");
    return found;
  };
  const sendDisabled = () =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label="Send to the goal agent"]',
    )?.disabled;
  const notice = () =>
    [...document.querySelectorAll(".goal-chat .notice")]
      .map((each) => `${each.getAttribute("role") ?? ""}|${text(each)}`)
      .join("\n");
  /** The server holds the request until `accept`, as opening a session takes seconds. */
  const held = (fake: FakeServer, goalSessionId = "gas_answer") => {
    const waiting: (() => void)[] = [];
    fake.onAnswerPlannerQuestion = (_b, targetId, goalId) =>
      new Promise((resolve) => {
        waiting.push(() =>
          resolve(
            ok(
              goalTurnAccepted({
                targetId,
                goalId,
                goalSessionId,
                conversation: "opened",
              }),
            ),
          ),
        );
      }) as never;
    return async (which = 0) => {
      fake.onGoalSessions = (_b, _targetId, goalId) =>
        ok({ goalId, sessions: [goalSessionView({ goalSessionId })] });
      waiting[which]?.();
      await settle();
      await settle();
    };
  };
  const alreadySent = (fake: FakeServer) => {
    fake.onAnswerPlannerQuestion = () =>
      refused(
        new PlannerQuestionRefused({
          questionId: "pq_2",
          reason: "already_sent",
          detail: "Answer for planner question #2 was already sent.",
        }),
      );
  };
  const retries = (app: App) =>
    (app.countdown as FakeCountdown).live.filter(
      (each) => each.ms === GOAL_CHAT_OPENING_RETRY_MS,
    );

  test("opening Chat opens the goal's chat on the oldest one, once", async () => {
    const { app, fake } = await openGoal("overview", { channels: TWO });
    expect(asked(fake)).toEqual([]);
    const accept = held(fake);
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
    expect(text()).toContain(`${QUESTION} Opening the goal chat to answer it…`);
    expect(notice()).toBe("");
    // Not again from another visit to the tab, or from a read that lands meanwhile.
    app.showGoalTab("overview");
    await settle();
    app.showGoalTab("chat");
    await app.loadPlannerChannels("goal_1");
    await app.loadGoalSessions("goal_1");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
    await accept();
    expect(asked(fake)).toEqual(["pq_2"]);
    expect(app.goalChatSession).toBe("gas_answer");
    expect(text()).toContain(
      "bit asked the goal agent to answer the planner's question #2",
    );
    expect(text()).not.toContain("Opening the goal chat");
  });

  test("words written while it opens stay in the box, and Send waits", async () => {
    const { app, fake } = await openGoal("overview");
    const accept = held(fake);
    app.showGoalTab("chat");
    await settle();
    expect(box().disabled).toBe(false);
    box().value = "It is a test account.";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    app.goalFiles.add([new File(["notes"], "notes.txt")]);
    await settle();
    expect(sendDisabled()).toBe(true);
    // The session is listed before the request that opens it has answered.
    fake.onGoalSessions = (_b, _targetId, goalId) =>
      ok({
        goalId,
        sessions: [goalSessionView({ goalSessionId: "gas_answer" })],
      });
    await app.loadGoalSessions("goal_1");
    await settle();
    expect(sendDisabled()).toBe(true);
    await accept();
    expect(app.goalChatSession).toBe("gas_answer");
    expect(box().value).toBe("It is a test account.");
    expect(app.goalFiles.items.map((item) => item.file.name)).toEqual([
      "notes.txt",
    ]);
    expect(sendDisabled()).toBe(false);
  });

  test("leaving Chat while it opens is not undone", async () => {
    const { app, fake } = await openGoal("overview");
    const accept = held(fake);
    app.showGoalTab("chat");
    await settle();
    app.showGoalTab("intents");
    await accept();
    expect(app.openGoalTab).toBe("intents");
    // The chat it opened is there on the way back, and no second one is opened.
    app.showGoalTab("chat");
    await settle();
    expect(app.goalChatSession).toBe("gas_answer");
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("a goal left and opened again while it opens keeps what is written and sent there", async () => {
    const { app, fake } = await openGoal("overview");
    const accept = held(fake);
    app.showGoalTab("chat");
    await settle();
    app.openGoal("goal_1", "overview");
    await settle();
    app.goalMessage = "Look at the export route";
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
    await app.sendGoalMessage();
    app.goalMessage = "And the import route";
    const session = app.goalChatSession;
    await accept();
    expect(app.goalChatSession).toBe(session);
    expect(app.goalChatSession).not.toBe("gas_answer");
    expect(app.goalTurns.map((turn) => turn.text)).toEqual([
      "Look at the export route",
    ]);
    expect(app.goalMessage).toBe("And the import route");
  });

  test("a refusal is said with the question, not tried again by itself, and the box works", async () => {
    const { app, fake } = await openGoal("overview", { channels: ONE });
    fake.onAnswerPlannerQuestion = () => unreachable("down");
    app.showGoalTab("chat");
    await settle();
    await settle();
    const said = `status|${QUESTION} Reply here to answer it.\nalert|The goal chat could not be opened on this question: No server answered at this address, so the goal agent was not asked.`;
    expect(asked(fake)).toEqual(["pq_2"]);
    expect(notice()).toBe(said);
    app.showGoalTab("overview");
    await settle();
    app.showGoalTab("chat");
    await app.loadPlannerChannels("goal_1");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
    // Reads that fail with it leave the question and the reason where they are.
    fake.onPlannerChannels = () => unreachable("down");
    fake.onGoalSessions = () => unreachable("down");
    await app.loadPlannerChannels("goal_1");
    await app.loadGoalSessions("goal_1");
    await settle();
    expect(notice()).toBe(said);
    // A plain reply opens the chat, and takes the notice away.
    box().value = "It is a test account.";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(sendDisabled()).toBe(false);
    await app.sendGoalMessage();
    await settle();
    expect(calls(fake, "sendGoalMessage").map((call) => call.args[3])).toEqual([
      "It is a test account.",
    ]);
    expect(notice()).not.toContain("The planner asks");
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("a refused Dismiss is not told as a chat that would not open", async () => {
    const { app, fake } = await openGoal("overview");
    fake.onDismissPlannerQuestion = () => unreachable("down");
    await app.dismissPlannerQuestion("pq_2");
    expect(app.plannerQuestionDetail["pq_2"]).not.toBe("");
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("not over a message being written, which the question is said above", async () => {
    const { app, fake } = await openGoal("overview");
    app.goalMessage = "Look at the export route";
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual([]);
    expect(box().value).toBe("Look at the export route");
    expect(notice()).toBe(`status|${QUESTION} Reply here to answer it.`);
    // Nor in the middle of writing it again.
    box().value = "";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(asked(fake)).toEqual([]);
  });

  test("not over files attached, or a harness picked for the session", async () => {
    const files = await openGoal("overview");
    files.app.goalFiles.add([new File(["notes"], "notes.txt")]);
    files.app.showGoalTab("chat");
    await settle();
    expect(asked(files.fake)).toEqual([]);
    expect(files.app.goalFiles.items).toHaveLength(1);

    const picked = await openGoal("overview");
    picked.app.stageGoalSessionPick({
      instanceId: "pi",
      model: "gpt-5.6-luna",
      modelOptions: [],
    });
    picked.app.showGoalTab("chat");
    await settle();
    expect(asked(picked.fake)).toEqual([]);
    expect(picked.app.goalSessionPickStaged?.instanceId).toBe("pi");
  });

  test("not under the model dialog; it opens once that is closed with nothing picked", async () => {
    const { app, fake } = await openGoal("chat", {
      channels: { ...CHANNELS, questions: [] },
    });
    click(
      document.querySelector<HTMLElement>(
        `button[aria-label^="This session's harness, model and thinking"]`,
      )!,
    );
    await settle();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    fake.onPlannerChannels = () => ok(CHANNELS);
    await app.loadPlannerChannels("goal_1");
    await settle();
    expect(asked(fake)).toEqual([]);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    click(button("Cancel"));
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("not on a goal with a session, an ended one included, nor on an ended goal", async () => {
    for (const state of ["idle", "ended"] as const) {
      const talked = await openGoal("overview", {
        sessions: [goalSessionView({ state })],
      });
      talked.app.showGoalTab("chat");
      await settle();
      expect(asked(talked.fake)).toEqual([]);
      expect(notice()).not.toContain("The planner asks");
    }
    const ended = await openGoal("overview", {
      goal: goalView({ goalId: "goal_1", status: "ended" }),
    });
    ended.app.showGoalTab("chat");
    await settle();
    expect(asked(ended.fake)).toEqual([]);
  });

  test("not while the sessions or the questions could not be read; once both were, it opens", async () => {
    const { app, fake } = await openGoal("overview");
    fake.onGoalSessions = () => unreachable("down");
    await app.loadGoalSessions("goal_1");
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual([]);
    fake.onPlannerChannels = () => unreachable("down");
    await app.loadPlannerChannels("goal_1");
    fake.onGoalSessions = (_b, _targetId, goalId) =>
      ok({ goalId, sessions: [] });
    await app.loadGoalSessions("goal_1");
    await settle();
    expect(asked(fake)).toEqual([]);
    fake.onPlannerChannels = () => ok(CHANNELS);
    await app.loadPlannerChannels("goal_1");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("a question that arrives while the empty Chat is on screen opens it", async () => {
    const { app, fake } = await openGoal("chat", {
      channels: { ...CHANNELS, questions: [] },
    });
    expect(asked(fake)).toEqual([]);
    fake.onPlannerChannels = () => ok(CHANNELS);
    await app.loadPlannerChannels("goal_1");
    await settle();
    expect(asked(fake)).toEqual(["pq_2"]);
  });

  test("a chat another request is opening is waited for and shown, not refused or opened twice", async () => {
    const { app, fake } = await openGoal("overview");
    alreadySent(fake);
    app.showGoalTab("chat");
    await settle();
    expect(text()).toContain("Opening the goal chat to answer it…");
    expect(notice()).toBe("");
    expect(retries(app)).toHaveLength(1);
    fake.onGoalSessions = (_b, _targetId, goalId) =>
      ok({
        goalId,
        sessions: [goalSessionView({ goalSessionId: "gas_other" })],
      });
    const reads = calls(fake, "goalConversation").length;
    retries(app)[0]?.fire();
    await settle();
    await settle();
    expect(app.goalChatSession).toBe("gas_other");
    expect(calls(fake, "goalConversation").length).toBe(reads + 1);
    expect(text()).not.toContain("Opening the goal chat");
    expect(retries(app)).toHaveLength(0);
  });

  test("a chat that never opens elsewhere is given up on, and leaving the goal stops asking", async () => {
    const { app, fake } = await openGoal("overview", { channels: ONE });
    alreadySent(fake);
    app.showGoalTab("chat");
    await settle();
    for (let n = 0; n < GOAL_CHAT_OPENING_TRIES; n += 1) {
      expect(retries(app)).toHaveLength(1);
      retries(app)[0]?.fire();
      await settle();
    }
    expect(retries(app)).toHaveLength(0);
    expect(asked(fake)).toHaveLength(GOAL_CHAT_OPENING_TRIES + 1);
    expect(notice()).toContain("was already sent.");

    const left = await openGoal("overview");
    alreadySent(left.fake);
    left.app.showGoalTab("chat");
    await settle();
    expect(retries(left.app)).toHaveLength(1);
    left.app.closeGoal();
    expect(retries(left.app)).toHaveLength(0);
  });

  test("Answer on Overview says it is opening in Chat too, where no second one starts", async () => {
    const { app, fake } = await openGoal("overview", { channels: TWO });
    const accept = held(fake);
    click(byLabel("Answer question 3"));
    app.showGoalTab("chat");
    await settle();
    expect(asked(fake)).toEqual(["pq_3"]);
    expect(text()).toContain(
      "The planner asks: “May workers create a second tenant?” Opening the goal chat",
    );
    await accept();
    expect(app.goalChatSession).toBe("gas_answer");
    expect(asked(fake)).toEqual(["pq_3"]);
  });
});

describe("the goal's question count", () => {
  test("the goal switcher says how many planner questions wait", async () => {
    await openGoal("overview");
    expect(byLabel("needs you: 1 planner question").getAttribute("title")).toBe(
      "Needs you: 1 planner question",
    );
  });
});

describe("Plan next under focus, gone with a round started elsewhere (4c)", () => {
  test("focus moves to the running round's button, never the page, and the open round stays", async () => {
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
    // Another tab opened round 3: the live feed brings it, and Plan next goes.
    fake.onGoalRounds = () => ok({ rounds: [running, ROUND] });
    fake.onRounds = () =>
      ok([runningRound({ roundId: "rnd_9", goalId: "goal_1" })]);
    await app.loadPlanRounds("goal_1");
    await app.loadRunningRounds();
    await settle();
    await settle();
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Round 3 running, open it",
    );
    expect(text(document.querySelector(".picker .trigger"))).toContain(
      "Round 2",
    );
  });
});
