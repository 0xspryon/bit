/**
 * The goal chat rebuilt on the shared chat shell (bug-forge C2, A9 H2–H2e), driven through
 * the real app as the operator reaches it: the goal's Chat tab.
 *
 * What it pins: the operator's words are their bubble and the agent's reply is prose (the
 * shared thread, not the ledger rows); a critical action takes the composer's slot tagged
 * Critical action, and Approve once sends that one answer by the action's id and gives the box
 * back; the session picker sits in H2's bar and switches sessions; a paused goal's chat keeps
 * its box (goal chats are never ended by Pause or End) and says so in one line.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  ConversationModelRefused,
  GoalConversationRefused,
  type GoalConversationView,
  type GoalSessionView,
  type GoalView,
  type PendingQuestion,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalConversationView,
  goalSettingsView,
  goalView,
  harnessInstance,
  ok,
  refused,
  replayItem,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;
const text = (root: ParentNode | null | undefined = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const noComments = (html: string): string => html.replace(/<!--.*?-->/g, "");

const CRITICAL: PendingQuestion = {
  questionId: "cra_1",
  harnessSessionId: "ses_goal",
  tag: "critical",
  fields: [
    {
      key: "critical_action",
      header: "Critical action",
      question:
        "Send this message to Worker 1 on “LOOPER”?\n\n“Cancel order 2 as alice, then read it back.”",
      kind: "one",
      options: [
        { label: "Approve once", description: "Send this one message." },
        { label: "Read-only instead", description: "Nothing is sent." },
        { label: "Deny", description: "No message is sent." },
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

const sessionView = (over: Partial<GoalSessionView>): GoalSessionView => ({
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

const openChat = async (
  over: {
    readonly goal?: GoalView;
    readonly question?: PendingQuestion | null;
    readonly sessions?: readonly GoalSessionView[];
    /** The replay's answer, over the default operator message and reply. */
    readonly replay?: Partial<GoalConversationView>;
    /** Whether the server configures the default Claude Code instance. */
    readonly harnesses?: boolean;
    /** Pi beside it, for the rail's other harness (fix 2, N2). */
    readonly pi?: boolean;
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const goal = over.goal ?? goalView({ goalId: "goal_1", status: "running" });
  const fake = new FakeServer();
  if (over.harnesses === true)
    fake.onHarnesses = () =>
      ok([
        harnessInstance(),
        ...(over.pi === true
          ? [
              harnessInstance({
                instanceId: "pi",
                driver: "pi",
                displayName: "Pi",
                isDefault: false,
                defaultModel: "gpt-5.6-luna",
                models: [{ id: "gpt-5.6-luna" }],
              }),
            ]
          : []),
      ]);
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onGoalSessions = (_b, _t, goalId) =>
    ok({ goalId, sessions: [...(over.sessions ?? [sessionView({})])] });
  fake.onGoalConversation = (_b, targetId, goalId) =>
    ok(
      goalConversationView({
        targetId,
        goalId,
        source: "harness",
        live: true,
        harnessSessionId: "ses_goal",
        question: over.question ?? null,
        items: [
          replayItem(0, "turn.operator", "Can Worker 1 try one write?", {
            goalId,
          }),
          replayItem(1, "turn.reply", "Changing another account is critical.", {
            goalId,
          }),
        ],
        ...over.replay,
      }),
    );
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "chat");
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

describe("the goal chat in the shared thread (A9 H2)", () => {
  test("the operator's words are their bubble and the agent's reply is prose, not ledger rows", async () => {
    await openChat();
    const html = noComments(document.body.innerHTML);
    expect(html).toMatch(
      /<div class="bubble[^"]*">Can Worker 1 try one write\?<\/div>/,
    );
    expect(text(document.querySelector(".chat .prose"))).toContain(
      "Changing another account is critical.",
    );
    // The old ledger's kind labels are gone.
    expect(document.querySelector(".kind.mono")).toBeNull();
    expect(
      document.querySelector<HTMLTextAreaElement>("#goal-message")?.placeholder,
    ).toBe("Message the goal agent…");
  });

  test("a critical action takes the box's slot; Approve once answers it by its id and gives the box back", async () => {
    const { fake } = await openChat({ question: CRITICAL });
    const dock = document.querySelector(".question-dock");
    expect(text(dock)).toContain("The goal agent needs your approval");
    expect(text(dock?.querySelector(".tag.critical"))).toBe("Critical action");
    expect(document.getElementById("goal-message")).toBeNull();
    fake.onAnswerGoalQuestion = (_b, _t, _g, questionId) =>
      ok({ questionId, settled: "answered" });
    // Once answered, the session's replay holds no question.
    fake.onGoalConversation = (_b, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          source: "harness",
          live: true,
          question: null,
          items: [
            replayItem(0, "turn.operator", "Can Worker 1 try one write?", {
              goalId,
            }),
          ],
        }),
      );
    const approve = [
      ...(dock?.querySelectorAll<HTMLElement>(".option") ?? []),
    ].find((each) => text(each).includes("Approve once"));
    click(approve as HTMLElement);
    await settle();
    const send = [
      ...(dock?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((each) => text(each).startsWith("Send"));
    click(send as HTMLButtonElement);
    for (let index = 0; index < 4; index += 1) await settle();
    const call = fake.calls.find(
      (each) => each.method === "answerGoalQuestion",
    );
    expect(String(call?.args[3])).toBe("cra_1");
    expect(JSON.stringify(call?.args[4])).toBe(
      '{"critical_action":["Approve once"]}',
    );
    expect(document.querySelector(".question-dock")).toBeNull();
    expect(document.getElementById("goal-message")).not.toBeNull();
  });

  test("the session picker sits in the bar above the thread and switches sessions", async () => {
    const { app } = await openChat({
      // Newest first, as the server lists them (A9 H2b).
      sessions: [
        sessionView({
          goalSessionId: "gas_2",
          harnessSessionId: "ses_2",
          openedAt: AT + 60_000,
          lastActiveAt: AT + 60_000,
        }),
        sessionView({ goalSessionId: "goal_1", openedAt: AT }),
      ],
    });
    const bar = document.querySelector(".session-bar");
    const trigger = bar?.querySelector<HTMLButtonElement>(".picker");
    expect(trigger).not.toBeNull();
    click(trigger as HTMLButtonElement);
    await settle();
    const rows = [...document.querySelectorAll<HTMLElement>(".entry .row")];
    expect(rows.map((row) => text(row.querySelector(".name")))).toEqual([
      "Session 2",
      "Session 1",
    ]);
    // The other session than the one open: picking it opens it.
    const before = app.goalChatSession;
    const other = before === "gas_2" ? 1 : 0;
    click(rows[other] as HTMLElement);
    await settle();
    expect(app.goalChatSession).toBe(before === "gas_2" ? "goal_1" : "gas_2");
    expect(app.goalChatSession).not.toBe(before);
  });

  test("a paused goal's chat keeps its box and says so in one line (bug-forge B)", async () => {
    await openChat({
      goal: goalView({ goalId: "goal_1", status: "paused", startedAt: AT }),
    });
    expect(document.getElementById("goal-message")).not.toBeNull();
    expect(text(document.querySelector(".chat-shell .stack"))).toContain(
      "The goal is paused: no new rounds or attempts start. This chat stays open.",
    );
  });

  test("an ended goal's chat keeps its box and says so in one line (R6)", async () => {
    await openChat({
      goal: goalView({
        goalId: "goal_1",
        status: "completed_met",
        startedAt: AT,
      }),
    });
    expect(document.getElementById("goal-message")).not.toBeNull();
    expect(text(document.querySelector(".chat-shell .stack"))).toContain(
      "This goal is over. This chat stays open",
    );
  });
});

/**
 * The replay's notes, short and true (bug-forge C2 fix 1, L5, R7).
 */
describe("what a goal chat's replay says about itself", () => {
  test("a chat bit opened (Answer) starts with bit's message as its first turn, not under 'earlier in this session' (L5)", async () => {
    await openChat({
      replay: {
        items: [
          replayItem(
            0,
            "turn.other",
            "bit asked the goal agent to answer the planner's question #1: “Is bob a test account?”",
            { goalId: "goal_1", headline: "bit" },
          ),
          replayItem(1, "turn.reply", "Which applies to bob?", {
            goalId: "goal_1",
          }),
        ],
      },
    });
    const thread = text(document.querySelector(".chat-shell"));
    expect(thread).toContain("bit asked the goal agent to answer");
    expect(thread).toContain("Which applies to bob?");
    expect(thread).not.toContain("earlier in this session");
    expect(thread).not.toContain("not held anywhere");
    expect(document.querySelector(".chat-shell .earlier")).toBeNull();
  });

  test("records with no message before them still sit under 'earlier in this session' when bit did not open the session", async () => {
    await openChat({
      replay: {
        items: [
          replayItem(0, "turn.reply", "From before this page could see.", {
            goalId: "goal_1",
          }),
          replayItem(1, "turn.operator", "Can Worker 1 try one write?", {
            goalId: "goal_1",
          }),
        ],
      },
    });
    expect(document.querySelector(".chat-shell .earlier")).not.toBeNull();
  });

  test("a session whose transcript is gone says so in one sentence, under no 'earlier in this session' seam (L5)", async () => {
    await openChat({
      replay: {
        source: "forgotten",
        live: false,
        items: [],
        note: "Claude Code no longer has this conversation; your next message starts a new one.",
      },
    });
    const thread = text(document.querySelector(".chat-shell"));
    expect(thread).toContain(
      "Claude Code no longer has this conversation; your next message starts a new one.",
    );
    expect(document.querySelector(".chat-shell .earlier")).toBeNull();
  });

  test("a refused write shows the server's stated failure, not 'unresolved', and a tool shows its output (fix 2, M1)", async () => {
    const goalId = "goal_1";
    await openChat({
      replay: {
        items: [
          replayItem(0, "turn.operator", "Message Worker 1.", { goalId }),
          replayItem(1, "tool.call", "", {
            goalId,
            toolName: "read_task",
            tool: "read_task",
            callId: "call_read",
            input: "{}",
          }),
          replayItem(2, "tool.result", "", {
            goalId,
            callId: "call_read",
            outcome: "ok",
            output: '{"objective":"Find the coupon bug"}',
          }),
          replayItem(3, "tool.call", "", {
            goalId,
            toolName: "message_worker",
            tool: "message_worker",
            callId: "call_refused",
            input:
              '{"attempt_id":"att_1","operation_id":"msg_1","message":"Go on","critical":false,"why":"nudge"}',
          }),
          replayItem(4, "tool.result", "", {
            goalId,
            callId: "call_refused",
            outcome: "failed",
            output: '{"_tag":"GoalToolRefused","reason":"not_running"}',
          }),
          replayItem(5, "turn.reply", "The worker is not running.", {
            goalId,
          }),
        ],
      },
    });
    // The tool rows sit in a collapsed run of commands: open every disclosure.
    for (const each of document.querySelectorAll<HTMLButtonElement>(
      ".chat-shell button[aria-expanded='false']",
    ))
      click(each);
    await settle();
    const thread = text(document.querySelector(".chat-shell"));
    expect(thread).toContain("Find the coupon bug");
    expect(thread).toContain(
      "The harness reported this call failed, so nothing was written.",
    );
    expect(thread).toContain(
      'failed: {"_tag":"GoalToolRefused","reason":"not_running"}',
    );
    expect(thread).not.toContain("neither a record nor a stated failure");
  });

  test("a request row headed by a long question cuts it to one line, the whole question on hover (fix 2, N1)", async () => {
    const question =
      "STUBBORN: run this one foreground shell command and wait for it:\nfor i in $(seq 1 150); do curl -s http://127.0.0.1:4698/; done\nthen run it again, twice more.";
    await openChat({
      replay: {
        items: [
          replayItem(0, "turn.operator", "Ask the worker.", {
            goalId: "goal_1",
          }),
          replayItem(
            1,
            "intent.chain",
            "Messaged a worker, with your approval.",
            {
              goalId: "goal_1",
              origin: "record",
              headline: question,
            },
          ),
        ],
      },
    });
    for (const each of document.querySelectorAll<HTMLButtonElement>(
      ".chat-shell button[aria-expanded='false']",
    ))
      click(each);
    await settle();
    const line = document.querySelector<HTMLElement>(
      ".chat-shell .sig.one-line .headline-line",
    );
    expect(line).not.toBeNull();
    expect(line?.getAttribute("title")).toBe(question);
    expect(text(document.querySelector(".chat-shell"))).toContain(
      "Messaged a worker, with your approval.",
    );
  });

  test("a worker write folded with its call names its intent by the question on one line, the whole of it on hover (bug-forge D, C2 review 3 N2)", async () => {
    const question =
      "Does a second session see the first one's cart when both switch accounts at once, and does the total follow the cart or the account?";
    await openChat({
      replay: {
        items: [
          replayItem(0, "turn.operator", "Nudge the worker.", {
            goalId: "goal_1",
          }),
          replayItem(1, "tool.call", "", {
            goalId: "goal_1",
            toolName: "message_worker",
            tool: "message_worker",
            callId: "call_plain",
            input:
              '{"attempt_id":"att_1","operation_id":"msg_9","message":"Read the export route too.","critical":false,"why":"the operator asked"}',
          }),
          replayItem(2, "tool.result", "", {
            goalId: "goal_1",
            callId: "call_plain",
            outcome: "ok",
            output: '{"status":"delivered","delivered":true,"replayed":false}',
          }),
          replayItem(
            3,
            "intent.chain",
            "Messaged Worker 1 from the goal chat.",
            {
              goalId: "goal_1",
              origin: "record",
              headline: question,
              writeId: "msg_9",
            },
          ),
        ],
      },
    });
    for (const each of document.querySelectorAll<HTMLButtonElement>(
      ".chat-shell button[aria-expanded='false']",
    ))
      click(each);
    for (const each of document.querySelectorAll<HTMLElement>(
      ".chat-shell details:not([open]) > summary",
    ))
      click(each);
    await settle();
    const line = document.querySelector<HTMLElement>(
      ".chat-shell .sig.about .headline-line",
    );
    expect(line?.getAttribute("title") ?? "no question line").toBe(question);
  });

  test("a replay read while the harness held nothing yet, with rows since, carries no 'holds nothing' note (R7)", async () => {
    await openChat({
      replay: {
        source: "pending",
        note: "Claude Code holds nothing for this conversation yet. What the agent says will appear here as it says it.",
      },
    });
    const thread = text(document.querySelector(".chat-shell"));
    expect(thread).toContain("Changing another account is critical.");
    expect(thread).not.toContain("holds nothing for this conversation yet");
  });
});

/**
 * The composer's model pill (bug-forge C2 fix 1, A9 H2c): the session's harness › model ›
 * thinking, switched on `switchGoalModel` from its next message, read back from the answer.
 */
describe("the goal chat's agent pill (bug-forge C3, A9 H2, A7 E7)", () => {
  test("names the goal agent bit chooses by role, before the instance pill, and cannot be changed", async () => {
    await openChat({ harnesses: true });
    const strip = document.querySelector(".goal-thread .agent-pill");
    expect(strip?.getAttribute("aria-disabled")).toBe("true");
    expect((strip?.textContent ?? "").trim()).toStartWith("goal-agent");
    // Nothing to open: no button inside, and it comes before the instance pill.
    expect(strip?.querySelector("button")).toBeNull();
    const pill = document.querySelector(
      'button[aria-label^="This session\'s harness, model and thinking"]',
    );
    expect(
      strip !== null &&
        pill !== null &&
        (strip.compareDocumentPosition(pill) &
          Node.DOCUMENT_POSITION_FOLLOWING) !==
          0,
    ).toBe(true);
  });

  test("with one goal-role definition of another name, that one is named", async () => {
    const { app, fake } = await openChat({ harnesses: true });
    fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          definitions: [
            { id: "scout", role: "goal", description: "The goal agent." },
          ],
        }),
      );
    await app.goalSettings.loadGoal("acme-corp", "goal_1");
    await settle();
    expect(
      (
        document.querySelector(".goal-thread .agent-pill")?.textContent ?? ""
      ).trim(),
    ).toStartWith("scout");
  });
});

describe("the goal chat's model pill", () => {
  const pill = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label^="This session\'s harness, model and thinking"]',
    );
  const dialogRows = (selector: string): HTMLButtonElement[] => [
    ...([...document.querySelectorAll('[role="dialog"]')]
      .at(-1)
      ?.querySelectorAll<HTMLButtonElement>(selector) ?? []),
  ];
  const confirmButton = (): HTMLButtonElement | undefined =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((each) =>
      /Use for this session|Switching…/.test(text(each)),
    );

  test("it reads back what the session runs: harness, model and level", async () => {
    await openChat({
      harnesses: true,
      sessions: [
        sessionView({
          model: "claude-opus-5",
          modelOptions: [{ id: "effort", value: "high" }],
        }),
      ],
    });
    const chip = pill();
    expect(chip).not.toBeNull();
    expect(text(chip)).toContain("Claude Code");
    expect(text(chip)).toContain("claude-opus-5");
    expect(text(chip)).toContain("High");
  });

  test("a switch sends the model and its level together for this session, and the pill and the line follow the answer", async () => {
    const { fake } = await openChat({
      harnesses: true,
      sessions: [sessionView({ model: "claude-sonnet-5" })],
    });
    click(pill() as HTMLButtonElement);
    await settle();
    const opus = dialogRows(".model-row").find((row) =>
      text(row).startsWith("claude-opus-5"),
    );
    click(opus as HTMLButtonElement);
    await settle();
    const high = dialogRows(".option-row").find((row) => text(row) === "High");
    click(high as HTMLButtonElement);
    await settle();
    click(confirmButton() as HTMLButtonElement);
    for (let index = 0; index < 4; index += 1) await settle();

    const call = fake.calls.find((each) => each.method === "switchGoalModel");
    expect(JSON.stringify(call?.args.slice(1))).toBe(
      JSON.stringify([
        "acme-corp",
        "goal_1",
        "goal_1",
        {
          model: "claude-opus-5",
          modelOptions: [{ id: "effort", value: "high" }],
        },
      ]),
    );
    expect(text(pill())).toContain("claude-opus-5");
    expect(text(pill())).toContain("High");
    expect(text(document.querySelector(".chat-shell .stack"))).toContain(
      "Now on claude-opus-5",
    );
    // The dialog closed on the answer.
    expect(confirmButton()).toBeUndefined();
  });

  test("a refused switch says why in the error dialog, and the pill stays on the session's model", async () => {
    const { fake } = await openChat({
      harnesses: true,
      sessions: [sessionView({ model: "claude-sonnet-5" })],
    });
    fake.onSwitchGoalModel = () =>
      refused(
        new ConversationModelRefused({
          reason: "harness_unreachable",
          detail:
            "the harness did not clearly answer, so the session may not have moved",
        }),
      );
    click(pill() as HTMLButtonElement);
    await settle();
    click(
      dialogRows(".model-row").find((row) =>
        text(row).startsWith("claude-opus-5"),
      ) as HTMLButtonElement,
    );
    await settle();
    click(confirmButton() as HTMLButtonElement);
    for (let index = 0; index < 4; index += 1) await settle();
    expect(text()).toContain("Model not switched");
    expect(text()).toContain("did not clearly answer");
    expect(text(pill())).toContain("claude-sonnet-5");
  });

  const FRESH_TITLE = "What this session's first message opens it on";
  const dialogText = (): string =>
    text([...document.querySelectorAll('[role="dialog"]')].at(-1) ?? null);
  const newSessionCalls = (fake: FakeServer) =>
    fake.calls.filter((each) => each.method === "newGoalSession");

  test("a new session's pill opens the dialog, on the goal's Settings pill and with every harness offered (round uata, UAT item 10)", async () => {
    const { app } = await openChat({ harnesses: true, pi: true });
    app.startNewGoalSession();
    await settle();
    const chip = pill();
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("title")).toContain(
      `${FRESH_TITLE}: the goal's goal-agent pill in Settings.`,
    );
    expect(text(chip)).toContain("Claude Code");
    click(chip as HTMLButtonElement);
    await settle();
    // No harness is locked: a session that has not started is on none yet.
    expect(
      dialogRows(".rail-row").map((row) => row.getAttribute("aria-disabled")),
    ).toEqual([null, null]);
    expect(
      document.querySelectorAll('[role="dialog"] .rail-locked').length,
    ).toBe(0);
    expect(dialogText()).toContain(
      "This session has not started: its first message opens it on what you pick here. The goal's default in Settings does not change, and once the session has started its harness is fixed.",
    );
  });

  test("Use for this session stages the pick and asks the server nothing; the first message opens the session on it, once", async () => {
    const { app, fake } = await openChat({ harnesses: true, pi: true });
    app.startNewGoalSession();
    await settle();
    click(pill() as HTMLButtonElement);
    await settle();
    click(
      dialogRows(".rail-row").find((row) =>
        text(row).includes(" Pi "),
      ) as HTMLButtonElement,
    );
    await settle();
    // Pi's own models are listed now, its default picked.
    expect(
      dialogRows(".model-row").some((row) =>
        text(row).startsWith("gpt-5.6-luna"),
      ),
    ).toBe(true);
    click(confirmButton() as HTMLButtonElement);
    await settle();
    expect(confirmButton()).toBeUndefined();
    expect(
      fake.calls.filter((each) => each.method === "switchGoalModel"),
    ).toHaveLength(0);
    expect(newSessionCalls(fake)).toHaveLength(0);
    expect(
      fake.calls.filter((each) => each.method === "saveGoalSettings"),
    ).toHaveLength(0);
    expect(text(pill())).toContain("Pi");
    expect(text(pill())).toContain("gpt-5.6-luna");
    expect(pill()?.getAttribute("title")).toContain(
      `${FRESH_TITLE}: your pick for this session.`,
    );

    app.goalMessage = "a fresh look at the export route";
    await app.sendGoalMessage();
    for (let index = 0; index < 4; index += 1) await settle();
    expect(
      newSessionCalls(fake).map((each) => JSON.stringify(each.args.slice(1))),
    ).toEqual([
      JSON.stringify([
        "acme-corp",
        "goal_1",
        "a fresh look at the export route",
        [],
        { instanceId: "pi", model: "gpt-5.6-luna", modelOptions: [] },
      ]),
    ]);
    // Until the new session's own row arrives the pill says what it opened on, held.
    expect(app.goalSessionPickStaged).toBeUndefined();
    expect(text(document.querySelector(".chat-shell .strip"))).toContain(
      "gpt-5.6-luna",
    );
    // The pick was that session's alone: the next New session starts from Settings again.
    app.startNewGoalSession();
    await settle();
    expect(app.goalSessionPick).toBeUndefined();
    expect(text(pill())).toContain("Claude Code");
    app.goalMessage = "and another";
    await app.sendGoalMessage();
    await settle();
    expect(newSessionCalls(fake).at(-1)?.args[5]).toBeUndefined();
  });

  test("a model and a thinking level picked on the same harness are staged together", async () => {
    const { app, fake } = await openChat({ harnesses: true });
    app.startNewGoalSession();
    await settle();
    click(pill() as HTMLButtonElement);
    await settle();
    click(
      dialogRows(".model-row").find((row) =>
        text(row).startsWith("claude-opus-5"),
      ) as HTMLButtonElement,
    );
    await settle();
    click(
      dialogRows(".option-row").find(
        (row) => text(row) === "High",
      ) as HTMLButtonElement,
    );
    await settle();
    click(confirmButton() as HTMLButtonElement);
    await settle();
    expect(text(pill())).toContain("claude-opus-5");
    expect(text(pill())).toContain("High");
    app.goalMessage = "hello";
    await app.sendGoalMessage();
    await settle();
    expect(JSON.stringify(newSessionCalls(fake)[0]?.args[5])).toBe(
      JSON.stringify({
        instanceId: "claude-code",
        model: "claude-opus-5",
        modelOptions: [{ id: "effort", value: "high" }],
      }),
    );
  });

  test("Cancel stages nothing: the message opens the session as before, on the goal's pill", async () => {
    const { app, fake } = await openChat({ harnesses: true, pi: true });
    app.startNewGoalSession();
    await settle();
    click(pill() as HTMLButtonElement);
    await settle();
    click(
      dialogRows(".rail-row").find((row) =>
        text(row).includes(" Pi "),
      ) as HTMLButtonElement,
    );
    await settle();
    const cancel = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((each) => text(each) === "Cancel");
    click(cancel as HTMLButtonElement);
    await settle();
    expect(app.goalSessionPick).toBeUndefined();
    expect(text(pill())).toContain("Claude Code");
    app.goalMessage = "hello";
    await app.sendGoalMessage();
    await settle();
    expect(newSessionCalls(fake)[0]?.args[5]).toBeUndefined();
  });

  test("a goal nobody has talked to yet: its pill stages too, and the first message carries the pick; with none staged it goes the ordinary way", async () => {
    const first = await openChat({
      harnesses: true,
      pi: true,
      sessions: [],
      replay: {
        source: "absent",
        live: false,
        harnessSessionId: null,
        items: [],
      },
    });
    expect(first.app.goalChatFresh).toBe(true);
    first.app.goalMessage = "hello";
    await first.app.sendGoalMessage();
    await settle();
    expect(newSessionCalls(first.fake)).toHaveLength(0);
    expect(
      first.fake.calls.filter((each) => each.method === "sendGoalMessage"),
    ).toHaveLength(1);
    // Something was said: the session is no longer fresh, and nothing can be staged.
    expect(first.app.goalChatFresh).toBe(false);
    first.app.stageGoalSessionPick({
      instanceId: "pi",
      model: "gpt-5.6-luna",
      modelOptions: [],
    });
    expect(first.app.goalSessionPick).toBeUndefined();
    for (const each of mounted) each.destroy();
    mounted = [];

    const second = await openChat({
      harnesses: true,
      pi: true,
      sessions: [],
      replay: {
        source: "absent",
        live: false,
        harnessSessionId: null,
        items: [],
      },
    });
    click(pill() as HTMLButtonElement);
    await settle();
    click(
      dialogRows(".rail-row").find((row) =>
        text(row).includes(" Pi "),
      ) as HTMLButtonElement,
    );
    await settle();
    click(confirmButton() as HTMLButtonElement);
    await settle();
    second.app.goalMessage = "hello";
    await second.app.sendGoalMessage();
    await settle();
    expect(
      second.fake.calls.filter((each) => each.method === "sendGoalMessage"),
    ).toHaveLength(0);
    expect(JSON.stringify(newSessionCalls(second.fake)[0]?.args[5])).toBe(
      JSON.stringify({
        instanceId: "pi",
        model: "gpt-5.6-luna",
        modelOptions: [],
      }),
    );
  });

  test("a pick a session already opened on is never staged again, so no later message can open another session on it", async () => {
    const { app, fake } = await openChat({ harnesses: true, pi: true });
    app.startNewGoalSession();
    await settle();
    // As it stands once a first message was accepted, in a chat that is fresh again.
    app.goalSessionPick = {
      goalId: "goal_1",
      instanceId: "pi",
      model: "gpt-5.6-luna",
      modelOptions: [],
      openedSession: "gas_earlier",
    };
    await settle();
    expect(app.goalChatFresh).toBe(true);
    expect(app.goalSessionPickStaged).toBeUndefined();
    expect(text(pill())).toContain("Claude Code");
    app.goalMessage = "hello";
    await app.sendGoalMessage();
    await settle();
    expect(newSessionCalls(fake)).toHaveLength(1);
    expect(newSessionCalls(fake)[0]?.args[5]).toBeUndefined();
  });

  test("a first message the server refuses keeps the pick staged, to send again or change", async () => {
    const { app, fake } = await openChat({ harnesses: true, pi: true });
    app.startNewGoalSession();
    await settle();
    app.stageGoalSessionPick({
      instanceId: "pi",
      model: "gpt-5.6-luna",
      modelOptions: [],
    });
    fake.onNewGoalSession = () =>
      refused(
        new GoalConversationRefused({
          reason: "model_unavailable",
          detail: "'gpt-5.6-luna' is not in the catalogue of Pi",
        }),
      );
    app.goalMessage = "hello";
    await app.sendGoalMessage();
    await settle();
    expect(app.goalSessionPickStaged?.model).toBe("gpt-5.6-luna");
    expect(text(pill())).toContain("gpt-5.6-luna");
    expect(text()).toContain("is not in the catalogue of Pi");
  });

  test("an ended goal's session pill is held: the server would refuse the switch", async () => {
    await openChat({
      harnesses: true,
      goal: goalView({ goalId: "goal_1", status: "ended", startedAt: AT }),
      sessions: [sessionView({ model: "claude-sonnet-5" })],
    });
    expect(pill()).toBeNull();
    expect(text(document.querySelector(".chat-shell .strip"))).toContain(
      "claude-sonnet-5",
    );
  });
  test("a Pi GLM reply read back after its session is no longer live is named from its own instance's catalogue, not another's that lists the same id (bug-forge D fix 1, L4)", async () => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    // A z.ai Claude Code instance listed first, whose unlabelled entry reports the same id.
    fake.onHarnesses = () =>
      ok([
        harnessInstance({
          instanceId: "cc-zai",
          displayName: "Claude Code z.ai",
          isDefault: true,
          defaultModel: "sonnet",
          models: [{ id: "sonnet", reportedAs: "glm-5.3-flash" }],
        }),
        harnessInstance({
          instanceId: "pi-zai",
          driver: "pi",
          displayName: "Pi",
          isDefault: false,
          defaultModel: "zai/glm-5.3-flash",
          models: [{ id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" }],
        }),
      ]);
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onGoalSessions = (_b, _t, goalId) =>
      ok({
        goalId,
        sessions: [
          sessionView({
            harnessInstanceId: "pi-zai",
            model: "zai/glm-5.3-flash",
            live: false,
          }),
        ],
      });
    fake.onGoalConversation = (_b, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          source: "harness",
          live: false,
          harnessSessionId: "ses_goal",
          question: null,
          items: [
            replayItem(0, "turn.operator", "Which worker is stuck?", {
              goalId,
            }),
            replayItem(1, "turn.reply", "Worker 2 waits on a login.", {
              goalId,
              model: "glm-5.3-flash",
            }),
          ],
        }),
      );
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "chat");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    expect(
      [...document.querySelectorAll(".chat-shell .foot-text")].map((each) =>
        text(each).replace(/ · \d+s$/, ""),
      ),
    ).toEqual(["Goal agent · GLM-5.3 Flash"]);
  });

  test("an ended session's pill is held, with its model: the server would refuse the switch (fix 2, L4)", async () => {
    await openChat({
      harnesses: true,
      sessions: [
        sessionView({
          model: "claude-sonnet-5",
          state: "ended",
          live: false,
          endedAt: AT + 1,
        }),
      ],
    });
    expect(pill()).toBeNull();
    const held = document.querySelector(
      '.chat-shell .strip [title="The model this session ran on. It cannot be switched now."]',
    );
    expect(held).not.toBeNull();
    expect(text(held)).toContain("claude-sonnet-5");
  });

  test("another harness in the rail is drawn disabled with its reason, and picking it stages nothing (fix 2, N2, L4)", async () => {
    const { fake } = await openChat({
      harnesses: true,
      pi: true,
      sessions: [sessionView({ model: "claude-sonnet-5" })],
    });
    click(pill() as HTMLButtonElement);
    await settle();
    const piRow = dialogRows(".rail-row").find((row) =>
      text(row).includes(" Pi "),
    );
    expect(piRow?.getAttribute("aria-disabled")).toBe("true");
    const reason =
      "A goal session stays on Claude Code: a session on Pi opens from the goal's goal-agent pill in Settings.";
    expect(piRow?.getAttribute("title")).toBe(reason);
    // Said once under the rail, muted, however many harnesses are locked (bug-forge D, N3).
    expect(
      [...document.querySelectorAll('[role="dialog"] .rail-locked')].map(
        (each) => text(each),
      ),
    ).toEqual([
      "A goal session stays on Claude Code: a session on another harness opens from the goal's goal-agent pill in Settings.",
    ]);
    expect(
      document.querySelectorAll('[role="dialog"] .rail-reason'),
    ).toHaveLength(0);
    const ownRow = dialogRows(".rail-row").find((row) =>
      text(row).includes(" Claude Code "),
    );
    expect(ownRow?.getAttribute("aria-disabled")).toBeNull();
    click(piRow as HTMLButtonElement);
    await settle();
    // Still the session's harness: its models listed, and its own footer.
    expect(
      dialogRows(".model-row").some((row) =>
        text(row).startsWith("claude-opus-5"),
      ),
    ).toBe(true);
    expect(
      text([...document.querySelectorAll('[role="dialog"]')].at(-1)),
    ).not.toContain("cannot move to Pi");
    click(confirmButton() as HTMLButtonElement);
    for (let index = 0; index < 4; index += 1) await settle();
    const call = fake.calls.find((each) => each.method === "switchGoalModel");
    expect(JSON.stringify(call?.args[4])).toContain(
      '"model":"claude-sonnet-5"',
    );
  });
});

describe("what the goal agent saved, as a card (A26 S4)", () => {
  const RULE = "When the login stops working, pause the goal.";
  /** A reloaded chat: the harness's copy of the call and its answer, on either harness. */
  const saving = (
    toolName: "save_constraint" | "save_fact",
    tool: string,
    input: object,
    output: object,
    failed = false,
  ) => [
    replayItem(0, "turn.operator", RULE, { goalId: "goal_1" }),
    replayItem(1, "tool.call", "", {
      goalId: "goal_1",
      tool,
      toolName,
      callId: "c1",
      input: JSON.stringify(input),
    }),
    replayItem(2, "tool.result", "", {
      goalId: "goal_1",
      callId: "c1",
      output: JSON.stringify(output),
      outcome: failed ? "failed" : "ok",
    }),
    replayItem(3, "turn.reply", "Done.", { goalId: "goal_1" }),
  ];
  const card = () => document.querySelector(".receipt");

  test("a constraint: its sentence, where it holds, and a link that opens it", async () => {
    const { app } = await openChat({
      replay: {
        items: saving(
          "save_constraint",
          "mcp__bit-goal__save_constraint",
          { kind: "policy", rule: RULE, operator_words: RULE },
          { saved: true, constraint_id: "con_1", said: "…" },
        ),
      },
    });
    expect(card()?.getAttribute("aria-label")).toBe("Saved as a constraint");
    expect(text(card())).toBe(
      `Saved as a constraint Open in Constraints ${RULE} Holds on whole target · policy rule`,
    );
    expect(card()?.querySelectorAll("button")).toHaveLength(0);
    expect(document.querySelector(".chat .run")).toBeNull();
    const link = card()?.querySelector("a");
    expect(link?.getAttribute("href")).toContain("con_1");
    click(link as HTMLElement);
    await settle();
    expect(app.constraints.openId).toBe("con_1");
  });

  test("a fact on a node, from Pi: no rule type, and it opens on Facts", async () => {
    const { app } = await openChat({
      replay: {
        items: saving(
          "save_fact",
          "bit_save_fact",
          { fact: "Two logins.", node: "shop.test/admin", operator_words: "x" },
          { saved: true, fact_id: "fac_1", said: "…" },
        ),
      },
    });
    expect(text(card())).toBe(
      "Saved as a fact Open in Facts Two logins. Holds on shop.test/admin",
    );
    click(card()?.querySelector("a") as HTMLElement);
    await settle();
    expect(app.facts.openId).toBe("fac_1");
  });

  test("saved already and refused stay one line each (S10)", async () => {
    await openChat({
      replay: {
        items: saving(
          "save_constraint",
          "mcp__bit-goal__save_constraint",
          { kind: "policy", rule: RULE, operator_words: RULE },
          { saved: false, constraint_id: "con_1", said: "Nothing to save" },
        ),
      },
    });
    expect(card()).toBeNull();
    expect(text(document.querySelector(".chat .run summary"))).toContain(
      "Ran 1 command",
    );
    expect(text(document.querySelector(".chat .run summary"))).not.toContain(
      "unresolved",
    );
  });
});
