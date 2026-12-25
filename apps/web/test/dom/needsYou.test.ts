/**
 * The Needs you page (round needsyou, A21), mounted against a real `App` over the hand-written
 * control plane: what each item's buttons send, what stays on the page after a decision here
 * or elsewhere, what a refusal leaves, and the numbers the rail, the lists of targets and the
 * hidden rail show for it. Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  IntentRefused,
  type GoalView,
  type LiveQuestion,
  type NeedsYouItem,
} from "@bit/contracts";

import { App, NEEDS_YOU_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import NeedsYou from "../../src/lib/screens/NeedsYou.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import Welcome from "../../src/lib/screens/Welcome.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalSettingsView,
  goalView,
  liveCursor,
  liveItem,
  ok,
  refused,
  targetSummary,
  unreachable,
} from "../fakeServer";
import {
  AGENT_QUESTION,
  APPROVAL,
  CONSTRAINT,
  CRITICAL_MESSAGE,
  CRITICAL_STOP,
  DUPLICATE,
  OUTCOME_UNKNOWN,
  PAUSED,
  PLANNER_QUESTION,
  REPORT_FAILED,
  SIDE_QUEST,
  TRIAGE,
} from "../needsYouFixtures";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const GOAL = goalView({
  goalId: "goal_1",
  title: "Solve this lab.",
  status: "running",
});

const list = (
  fake: FakeServer,
  items: readonly NeedsYouItem[],
  goals: readonly GoalView[] = [GOAL],
) => {
  fake.needsYouList = { items, goals, runningWorkers: 0 };
};

const open = async (
  items: readonly NeedsYouItem[],
  goals: readonly GoalView[] = [GOAL],
  arrange: (fake: FakeServer) => void = () => {},
) => {
  const fake = new FakeServer();
  list(fake, items, goals);
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake, clock };
};

const show = async (...args: Parameters<typeof open>) => {
  const opened = await open(...args);
  opened.app.toSection("needs-you");
  await settle();
  mounted.push(mountInto(NeedsYou, { app: opened.app }));
  await settle();
  return opened;
};

const clean = (words: string | null | undefined): string =>
  (words ?? "").replace(/\s+/g, " ").trim();
const li = (item: NeedsYouItem): Element => {
  const found = document.querySelector(`li[data-item="${item.key}"]`);
  if (found === null) throw new Error(`no item ${item.key}`);
  return found;
};
const text = (at: Element | null = document.body): string =>
  clean(at?.textContent);
const buttons = (item: NeedsYouItem): readonly string[] =>
  [...li(item).querySelectorAll("button")].map((each) => text(each));
const button = (item: NeedsYouItem, words: string): HTMLButtonElement => {
  const found = [...li(item).querySelectorAll("button")].find(
    (each) => text(each) === words,
  );
  if (found === undefined)
    throw new Error(`no "${words}" on ${item.key}: ${buttons(item).join()}`);
  return found;
};
const press = async (item: NeedsYouItem, words: string): Promise<void> => {
  const at = button(item, words);
  at.focus();
  click(at);
  await settle();
  await settle();
};
const type = async (item: NeedsYouItem, words: string): Promise<void> => {
  const box = li(item).querySelector("textarea");
  if (box === null) throw new Error("no text box");
  box.value = words;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const submit = async (item: NeedsYouItem): Promise<void> => {
  li(item)
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  await settle();
};
const order = (): readonly string[] =>
  [...document.querySelectorAll<HTMLElement>("li[data-item]")].map(
    (each) =>
      `${each.dataset["item"] ?? ""}${each.dataset["settled"] === undefined ? "" : " (settled)"}`,
  );
const focused = (): string => text(document.activeElement);
/**
 * What a browser does to the focus of a button that is disabled; happy-dom keeps it, and
 * blurs only what can have focus. Answers whether the page itself has the focus now.
 */
const dropFocus = (): boolean => {
  const other = document.querySelector<HTMLElement>("li[data-item] h2");
  other?.focus();
  other?.blur();
  return document.activeElement === document.body;
};
const sent = (fake: FakeServer, method: string): readonly unknown[] =>
  fake.calls
    .filter((call) => call.method === method)
    .map((call) => call.args.slice(2));

const caughtUp = async (fake: FakeServer) => {
  fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
  await settle();
};
const timers = (clock: FakeCountdown) =>
  clock.live.filter((armed) => armed.ms === NEEDS_YOU_REFRESH_MS);
const refreshed = async (clock: FakeCountdown) => {
  timers(clock)[0]?.fire();
  await settle();
  await settle();
};
let sequence = 0;
const record = (kind: string) =>
  liveItem({ id: `record:n${String(++sequence)}`, sequence, kind });

describe("what each item offers and sends", () => {
  test("a critical message: the label is the answer, on its own session; a stop has its two", async () => {
    const { fake } = await show([CRITICAL_MESSAGE, CRITICAL_STOP]);
    expect(buttons(CRITICAL_MESSAGE)).toEqual([
      "Approve once",
      "Read-only instead",
      "Deny",
    ]);
    expect(buttons(CRITICAL_STOP)).toEqual(["Stop worker", "Don't stop"]);
    // The label and its text are two words, also to a screen reader.
    expect(text(li(CRITICAL_MESSAGE))).toContain(
      "Intent: Does the article reader check",
    );
    list(fake, [CRITICAL_STOP]);
    await press(CRITICAL_MESSAGE, "Read-only instead");
    expect(sent(fake, "answerGoalQuestion")).toEqual([
      ["goal_1", "cra_1", { critical_action: ["Read-only instead"] }, "gas_1"],
    ]);
    expect(text(li(CRITICAL_MESSAGE))).toContain(
      "Read-only instead · just now",
    );
  });

  test("what the server had to add to an answer is under the quiet line", async () => {
    const { fake } = await show([CRITICAL_MESSAGE], [GOAL], (fake) => {
      fake.onAnswerGoalQuestion = () =>
        ok({
          questionId: "cra_1",
          settled: "answered",
          notice: "Its delivery could not be confirmed.",
        });
    });
    list(fake, []);
    await press(CRITICAL_MESSAGE, "Approve once");
    expect(text(li(CRITICAL_MESSAGE))).toContain(
      "Its delivery could not be confirmed.",
    );
  });

  test("a proposal: Approve at once, Decline with a specific reason only", async () => {
    const { fake } = await show([APPROVAL, SIDE_QUEST]);
    await press(APPROVAL, "Decline…");
    expect(buttons(APPROVAL)).toEqual(["Read all", "Decline", "Cancel"]);
    expect(button(APPROVAL, "Decline").disabled).toBe(true);
    await type(APPROVAL, "no");
    await submit(APPROVAL);
    expect(sent(fake, "rejectIntent")).toEqual([]);
    expect(li(APPROVAL).querySelector('[role="alert"]')).not.toBeNull();
    const why = "The membership endpoint is out of scope for this programme.";
    await type(APPROVAL, why);
    list(fake, [SIDE_QUEST]);
    await submit(APPROVAL);
    expect(sent(fake, "rejectIntent")).toEqual([["int_new", { reason: why }]]);
    expect(text(li(APPROVAL))).toContain("Declined · just now");
    await press(SIDE_QUEST, "Approve");
    expect(sent(fake, "approveIntent")).toEqual([["int_side"]]);
  });

  test("under an ended goal a proposal can only be declined, and says the goal ended", async () => {
    await show(
      [SIDE_QUEST, TRIAGE],
      [goalView({ goalId: "goal_1", status: "completed_met" })],
    );
    expect(buttons(SIDE_QUEST)).toEqual(["Decline…"]);
    expect(text(li(SIDE_QUEST))).toContain("Goal ended");
    expect(buttons(TRIAGE)).toEqual(["Re-triage", "Mark valid", "Dismiss…"]);
  });

  test("a triage: Re-triage, Mark valid after asking once, Dismiss with a reason", async () => {
    const { fake } = await show([TRIAGE]);
    await press(TRIAGE, "Mark valid");
    expect(sent(fake, "markTriageValid")).toEqual([]);
    expect(text(li(TRIAGE))).toContain(
      "You are confirming this without the triager.",
    );
    await press(TRIAGE, "Cancel");
    expect(focused()).toBe("Mark valid");
    await press(TRIAGE, "Dismiss…");
    await type(TRIAGE, "The host is not reflected.");
    await submit(TRIAGE);
    expect(sent(fake, "dismissTriage")).toEqual([
      ["tri_1", "The host is not reflected."],
    ]);
  });

  test("a failed review: Re-run, Accept after asking once, Return with notes; its link is the intent", async () => {
    const { fake } = await show([REPORT_FAILED]);
    expect(buttons(REPORT_FAILED)).toEqual([
      "Re-run review",
      "Accept",
      "Return…",
    ]);
    expect(
      li(REPORT_FAILED)
        .querySelector('a[aria-label="Open the intent"]')
        ?.getAttribute("href"),
    ).toBe("/t/acme-corp/goals/goal_1/intents/int_report");
    await press(REPORT_FAILED, "Accept");
    expect(sent(fake, "decideReport")).toEqual([]);
    await submit(REPORT_FAILED);
    expect(sent(fake, "decideReport")).toEqual([
      ["rep_1", { action: "accept" }],
    ]);
  });

  test("a constraint: approved, reworded in place, or rejected; a duplicate discarded with its reason", async () => {
    const { fake } = await show([CONSTRAINT, DUPLICATE]);
    await press(CONSTRAINT, "Edit and approve");
    expect(li(CONSTRAINT).querySelector("textarea")?.value).toBe(
      "Poll for five minutes after filing a ticket.",
    );
    await type(CONSTRAINT, "Poll for ten minutes.");
    await submit(CONSTRAINT);
    expect(sent(fake, "approveConstraint")).toEqual([
      [
        "con_1",
        {
          rule: "Poll for ten minutes.",
          why: "Two workers gave up too early.",
        },
      ],
    ]);
    expect(buttons(DUPLICATE)).toEqual(["Discard duplicate", "Approve anyway"]);
    await press(DUPLICATE, "Discard duplicate");
    expect(sent(fake, "rejectConstraint")).toEqual([
      ["con_2", "A duplicate of approved constraint con_0."],
    ]);
  });

  test("a planner question: Dismiss; Answer opens the goal chat on the session it was sent in", async () => {
    const { app, fake } = await show([PLANNER_QUESTION]);
    expect(buttons(PLANNER_QUESTION)).toEqual(["Answer", "Dismiss"]);
    await press(PLANNER_QUESTION, "Answer");
    expect(sent(fake, "answerPlannerQuestion")).toEqual([["goal_1", "pq_1"]]);
    expect([
      app.navItem,
      app.openGoalId,
      app.openGoalTab,
      app.goalSessionId,
    ]).toEqual(["goals", "goal_1", "chat", "gas_answer"]);
  });

  test("an agent's question is shown whole and opens its chat", async () => {
    const { app } = await show([AGENT_QUESTION]);
    expect(text(li(AGENT_QUESTION))).toContain("Which account may I use?");
    expect(text(li(AGENT_QUESTION))).toContain("May I create a second one?");
    expect(buttons(AGENT_QUESTION)).toEqual(["Open the chat"]);
    await press(AGENT_QUESTION, "Open the chat");
    expect([app.openGoalId, app.openGoalTab, app.goalSessionId]).toEqual([
      "goal_1",
      "chat",
      "gas_1",
    ]);
  });
});

describe("the operator is quicker than the server", () => {
  test("a button pressed twice sends once", async () => {
    const { fake } = await show([APPROVAL, TRIAGE]);
    let answer: (() => void) | undefined;
    fake.onApproveIntent = () =>
      new Promise((resolve) => {
        answer = () => resolve(ok(APPROVAL.intent));
      }) as never;
    const approve = button(APPROVAL, "Approve");
    // Both before the page is drawn again with the button disabled.
    click(approve);
    click(approve);
    await settle();
    expect(sent(fake, "approveIntent")).toEqual([["int_new"]]);
    answer?.();
    await settle();
  });

  test("an Answer that comes back after they went elsewhere leaves them there", async () => {
    const { app, fake } = await show([PLANNER_QUESTION]);
    const taken = fake.onAnswerPlannerQuestion;
    let answer: (() => void) | undefined;
    fake.onAnswerPlannerQuestion = (...args) =>
      new Promise((resolve) => {
        answer = () => resolve(taken(...args));
      }) as never;
    await press(PLANNER_QUESTION, "Answer");
    app.toSection("surface");
    await settle();
    answer?.();
    await settle();
    await settle();
    expect(sent(fake, "answerPlannerQuestion")).toHaveLength(1);
    expect([app.navItem, app.openGoalId]).toEqual(["surface", ""]);
  });
});

describe("Run and Resume open the app's own dialogs, though no goal is open", () => {
  test("Run this intent of an intent that never ran, then its item is settled", async () => {
    const never = {
      ...PAUSED,
      intent: { ...PAUSED.intent, attemptList: [] },
    };
    const { app, fake } = await show([never]);
    expect(app.openGoalId).toBe("");
    await press(never, "Run this intent");
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog)).toContain("Does the limiter reset?");
    const run = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (each) => text(each) === "Run",
    );
    // The fake configures no harness, so the dialog refuses: the run itself is asked here.
    expect(run?.disabled).toBe(true);
    list(fake, []);
    await app.startRun({});
    await settle();
    expect(fake.countOf("startRun")).toBe(1);
    expect(text(li(never))).toContain("Run started · just now");
    expect(app.intentExpanded).toBe("");
  });

  test("a refused Run reads the list again: the intent may have been taken", async () => {
    const never = {
      ...PAUSED,
      intent: { ...PAUSED.intent, attemptList: [] },
    };
    const { app, fake } = await show([never]);
    await press(never, "Run this intent");
    fake.onStartRun = () =>
      refused(
        new IntentRefused({
          reason: "not_allowed",
          detail: "This intent is already running.",
        }),
      ) as never;
    list(fake, []);
    await app.startRun({});
    await settle();
    expect(app.runDetail).toBe("This intent is already running.");
    expect(order()).toEqual([`${never.key} (settled)`]);
  });

  test("Resume names the worker, sends the attempt, and settles the item", async () => {
    const { app, fake } = await show([OUTCOME_UNKNOWN]);
    await press(OUTCOME_UNKNOWN, "Resume with Worker 1…");
    expect(text(document.querySelector('[role="dialog"]'))).toContain(
      "Does the coupon replay?",
    );
    // The worker definitions are the item's goal's.
    expect(sent(fake, "goalSettings")).toEqual([["goal_1"]]);
    list(fake, []);
    await app.submitIntentDialog();
    await settle();
    expect(sent(fake, "resumeIntent")).toEqual([
      ["int_unknown", { fromAttemptId: "att_2", workerIndex: 0 }],
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(text(li(OUTCOME_UNKNOWN))).toContain("Resumed · just now");
  });

  test("under a paused goal there is nothing to run: only the way to the intent", async () => {
    await show(
      [OUTCOME_UNKNOWN],
      [goalView({ goalId: "goal_1", status: "paused" })],
    );
    expect(buttons(OUTCOME_UNKNOWN)).toEqual([]);
  });
});

describe("a settled item", () => {
  test("keeps its place as a quiet line until another item is acted on, and focus goes to the next headline", async () => {
    const { app, fake } = await show([CRITICAL_MESSAGE, APPROVAL, TRIAGE]);
    expect(app.navCount("needs-you")).toBe(3);
    fake.onApproveIntent = () => {
      list(fake, [CRITICAL_MESSAGE, TRIAGE]);
      return ok(APPROVAL.intent);
    };
    await press(APPROVAL, "Approve");
    expect(order()).toEqual([
      CRITICAL_MESSAGE.key,
      `${APPROVAL.key} (settled)`,
      TRIAGE.key,
    ]);
    expect(app.navCount("needs-you")).toBe(2);
    expect(focused()).toBe("GET /view reflects the host.");
    await press(TRIAGE, "Dismiss…");
    expect(order()).toEqual([CRITICAL_MESSAGE.key, TRIAGE.key]);
  });

  test("the last one leaves focus on the page's heading, and nothing needs you", async () => {
    const { fake } = await show([APPROVAL]);
    fake.onApproveIntent = () => {
      list(fake, []);
      return ok(APPROVAL.intent);
    };
    await press(APPROVAL, "Approve");
    expect(focused()).toBe("Needs you");
    expect(text()).toContain("Nothing needs you");
    expect(order()).toEqual([`${APPROVAL.key} (settled)`]);
  });

  test("focus goes on also when the browser took it from the button while the server had the call", async () => {
    let whileAsked = false;
    const { fake } = await show([APPROVAL, TRIAGE]);
    fake.onApproveIntent = () => {
      whileAsked = dropFocus();
      list(fake, [TRIAGE]);
      return ok(APPROVAL.intent);
    };
    await press(APPROVAL, "Approve");
    expect(whileAsked).toBe(true);
    expect(focused()).toBe("GET /view reflects the host.");
  });

  test("the last in the list hands focus to the one above it, not to the top", async () => {
    const { fake } = await show([CRITICAL_MESSAGE, TRIAGE, APPROVAL]);
    list(fake, [CRITICAL_MESSAGE, TRIAGE]);
    await press(APPROVAL, "Approve");
    expect(focused()).toBe("GET /view reflects the host.");
  });

  test("is gone when the operator leaves and comes back", async () => {
    const { app, fake } = await show([APPROVAL, TRIAGE]);
    fake.onApproveIntent = () => {
      list(fake, [TRIAGE]);
      return ok(APPROVAL.intent);
    };
    await press(APPROVAL, "Approve");
    app.toSection("facts");
    app.toSection("needs-you");
    await settle();
    expect(order()).toEqual([TRIAGE.key]);
  });

  test("a read asked before the decision does not bring it back; a later one that lists it does", async () => {
    const { app, fake } = await show([REPORT_FAILED]);
    let answer: (() => void) | undefined;
    const before = fake.onNeedsYou;
    fake.onNeedsYou = () =>
      new Promise((resolve) => {
        const view = fake.needsYouList;
        answer = () => resolve(ok(view));
      }) as never;
    void app.needsYou.load("acme-corp");
    await settle();
    let behind: (() => void) | undefined;
    fake.onNeedsYou = () =>
      new Promise((resolve) => {
        behind = () => resolve(ok({ items: [], goals: [], runningWorkers: 0 }));
      }) as never;
    // The late answer lands first after the decision, then the read made behind it.
    fake.onDecideReport = () => ok({} as never);
    await press(REPORT_FAILED, "Re-run review");
    answer?.();
    await settle();
    expect(order()).toEqual([`${REPORT_FAILED.key} (settled)`]);
    behind?.();
    await settle();
    expect(order()).toEqual([`${REPORT_FAILED.key} (settled)`]);
    fake.onNeedsYou = before;
    // The re-run failed the same way: it waits again.
    await app.needsYou.load("acme-corp");
    await settle();
    expect(order()).toEqual([REPORT_FAILED.key]);
    expect(buttons(REPORT_FAILED)).toContain("Re-run review");
  });

  test("a Re-triage the server has not begun yet stays settled while the claim is as it was", async () => {
    const { app, fake } = await show([TRIAGE]);
    await press(TRIAGE, "Re-triage");
    expect(order()).toEqual([`${TRIAGE.key} (settled)`]);
    list(fake, [{ ...TRIAGE, since: TRIAGE.since + 60_000 }]);
    await app.needsYou.load("acme-corp");
    await settle();
    expect(order()).toEqual([TRIAGE.key]);
  });
});

describe("a decision that was not taken", () => {
  test("leaves the item with the server's reason and its buttons, and focus on the one pressed", async () => {
    const { fake } = await show([APPROVAL, TRIAGE]);
    fake.onApproveIntent = () => {
      dropFocus();
      return refused(
        new IntentRefused({
          reason: "not_allowed",
          detail: "This intent is no longer proposed.",
        }),
      );
    };
    await press(APPROVAL, "Approve");
    expect(text(li(APPROVAL).querySelector('[role="alert"]'))).toBe(
      "This intent is no longer proposed.",
    );
    expect(buttons(APPROVAL)).toEqual(["Read all", "Approve", "Decline…"]);
    expect(focused()).toBe("Approve");
    // The next try takes the sentence away.
    fake.onApproveIntent = () => ok(APPROVAL.intent);
    await press(APPROVAL, "Approve");
    expect(li(APPROVAL).querySelector('[role="alert"]')).toBeNull();
  });

  test("that came too late: the quiet line keeps the server's reason", async () => {
    const { fake } = await show([APPROVAL, TRIAGE]);
    fake.onApproveIntent = () =>
      refused(
        new IntentRefused({
          reason: "not_allowed",
          detail: "This intent is no longer proposed.",
        }),
      );
    list(fake, [TRIAGE]);
    await press(APPROVAL, "Approve");
    expect(text(li(APPROVAL))).toContain(
      "Settled elsewhere · just now This intent is no longer proposed.",
    );
  });

  test("is not why the item was settled later", async () => {
    const { app, fake } = await show([APPROVAL, TRIAGE]);
    fake.onApproveIntent = () => unreachable("offline");
    await press(APPROVAL, "Approve");
    expect(text(li(APPROVAL))).toContain("No server answered at this address.");
    list(fake, [TRIAGE]);
    await app.needsYou.load("acme-corp");
    await settle();
    expect(text(li(APPROVAL))).toContain("Settled elsewhere · just now");
    expect(text(li(APPROVAL))).not.toContain("No server answered");
  });

  test("is forgotten when the page is opened again", async () => {
    const { app, fake } = await show([APPROVAL]);
    fake.onApproveIntent = () => unreachable("offline");
    await press(APPROVAL, "Approve");
    expect(li(APPROVAL).querySelector('[role="alert"]')).not.toBeNull();
    app.toSection("goals");
    await settle();
    app.toSection("needs-you");
    await settle();
    expect(li(APPROVAL).querySelector('[role="alert"]')).toBeNull();
  });

  test("a refused form keeps what was typed", async () => {
    const { fake } = await show([TRIAGE]);
    fake.onDismissTriage = () => unreachable("offline");
    await press(TRIAGE, "Dismiss…");
    await type(TRIAGE, "The host is not reflected.");
    await submit(TRIAGE);
    expect(li(TRIAGE).querySelector("textarea")?.value).toBe(
      "The host is not reflected.",
    );
    expect(text(li(TRIAGE))).toContain("No server answered at this address.");
  });
});

describe("what happens elsewhere", () => {
  const question = (over: Partial<LiveQuestion>): LiveQuestion => ({
    _tag: "question",
    questionId: "cra_1",
    question: null,
    settled: "answered",
    attemptId: null,
    roundId: null,
    goalId: "goal_1",
    importId: null,
    at: 1,
    ...over,
  });

  test("an item settled elsewhere becomes a quiet line that says where; a new one takes its place in order", async () => {
    const { fake, clock } = await show([CRITICAL_MESSAGE, APPROVAL]);
    await caughtUp(fake);
    list(fake, [AGENT_QUESTION, TRIAGE]);
    fake.watch.send(question({}));
    await settle();
    await refreshed(clock);
    expect(order()).toEqual([
      `${CRITICAL_MESSAGE.key} (settled)`,
      `${APPROVAL.key} (settled)`,
      AGENT_QUESTION.key,
      TRIAGE.key,
    ]);
    expect(text(li(CRITICAL_MESSAGE))).toContain(
      "Settled in the goal chat · just now",
    );
    expect(text(li(APPROVAL))).toContain("Settled elsewhere · just now");
  });

  test("an older read that answers after a newer one changes nothing", async () => {
    const { app, fake } = await show([APPROVAL]);
    let late: (() => void) | undefined;
    fake.onNeedsYou = () =>
      new Promise((resolve) => {
        late = () =>
          resolve(ok({ items: [APPROVAL], goals: [GOAL], runningWorkers: 0 }));
      }) as never;
    void app.needsYou.load("acme-corp");
    await settle();
    fake.onNeedsYou = () => ok(fake.needsYouList);
    list(fake, [TRIAGE]);
    await app.needsYou.load("acme-corp");
    late?.();
    await settle();
    expect(order()).toEqual([`${APPROVAL.key} (settled)`, TRIAGE.key]);
  });

  test("a question that went without an answer says Withdrawn", async () => {
    const { fake, clock } = await show([CRITICAL_MESSAGE]);
    await caughtUp(fake);
    list(fake, []);
    fake.watch.send(question({ settled: "withdrawn" }));
    await settle();
    await refreshed(clock);
    expect(text(li(CRITICAL_MESSAGE))).toContain("Withdrawn · just now");
  });

  test("words typed into the form of an item settled elsewhere are kept; a refresh keeps an open form", async () => {
    const { app, fake } = await show([APPROVAL, TRIAGE]);
    await press(APPROVAL, "Decline…");
    await type(APPROVAL, "The endpoint is out of scope");
    list(fake, [{ ...APPROVAL, intent: { ...APPROVAL.intent } }, TRIAGE]);
    await app.needsYou.load("acme-corp");
    await settle();
    expect(li(APPROVAL).querySelector("textarea")?.value).toBe(
      "The endpoint is out of scope",
    );
    li(APPROVAL).querySelector("textarea")?.focus();
    list(fake, [TRIAGE]);
    await app.needsYou.load("acme-corp");
    await settle();
    expect(text(li(APPROVAL).querySelector("[data-unsent]"))).toBe(
      "What you had written was not sent: “The endpoint is out of scope”",
    );
    // The operator was in it: focus goes to the next headline, not to the page.
    expect(focused()).toBe("GET /view reflects the host.");
  });
});

describe("a list that could not be read", () => {
  test("never looks empty, and Try again reads it", async () => {
    const { app, fake } = await show([APPROVAL], [GOAL], (server) => {
      server.onNeedsYou = () => unreachable("offline");
    });
    expect(text()).toContain("Needs you could not be read");
    expect(text()).not.toContain("Nothing needs you");
    expect(app.navCount("needs-you")).toBeUndefined();
    fake.onNeedsYou = () => ok(fake.needsYouList);
    const again = [...document.querySelectorAll("button")].find(
      (each) => text(each) === "Try again",
    );
    if (again === undefined) throw new Error("no Try again");
    click(again);
    await settle();
    expect(order()).toEqual([APPROVAL.key]);
  });

  test("a failed re-read of an empty list is not the empty page; over a list it says so and keeps it", async () => {
    const { app, fake } = await show([]);
    expect(text()).toContain("Nothing needs you");
    fake.onNeedsYou = () => unreachable("offline");
    await app.needsYou.load("acme-corp");
    await settle();
    expect(text()).not.toContain("Nothing needs you");
    fake.onNeedsYou = () => ok(fake.needsYouList);
    list(fake, [APPROVAL]);
    await app.needsYou.load("acme-corp");
    fake.onNeedsYou = () => unreachable("offline");
    await app.needsYou.load("acme-corp");
    await settle();
    expect(order()).toEqual([APPROVAL.key]);
    expect(text()).toContain("may be out of date");
  });

  test("an empty list says how many workers run, and none at 0", async () => {
    const { app, fake } = await show([]);
    expect(text()).not.toContain("running");
    fake.needsYouList = { items: [], goals: [], runningWorkers: 2 };
    await app.needsYou.load("acme-corp");
    await settle();
    expect(text()).toContain("2 workers running");
  });
});

describe("the number, on every screen", () => {
  const rail = async (...args: Parameters<typeof open>) => {
    const opened = await open(...args);
    mounted.push(
      mountInto(Sidebar, { app: opened.app }),
      mountInto(TitleBar, { app: opened.app }),
    );
    await settle();
    return opened;
  };
  const item = () => document.querySelector('.item[data-item="needs-you"]');

  test("it stands first in the rail, in the warning colour with a dot, and on the hidden rail's toggle", async () => {
    const { app } = await rail([APPROVAL, TRIAGE]);
    expect(document.querySelector(".item")?.getAttribute("data-item")).toBe(
      "needs-you",
    );
    expect(text(item()?.querySelector(".count") ?? null)).toBe("2");
    expect(item()?.querySelector(".count")?.className).toContain("waiting");
    expect(item()?.querySelector(".dot")).not.toBeNull();
    expect(document.querySelector(".waiting-dot")).toBeNull();
    app.drawerHidden = true;
    await settle();
    expect(document.querySelector(".waiting-dot")).not.toBeNull();
    expect(document.querySelector(".drawer")?.getAttribute("aria-label")).toBe(
      "Show panel — 2 things need you",
    );
  });

  test("nothing waiting, or a list that was not read, is no number", async () => {
    const { app, fake } = await rail([]);
    expect(item()?.querySelector(".count")).toBeNull();
    fake.onNeedsYou = () => unreachable("offline");
    app.openTarget("other");
    await settle();
    expect(item()?.querySelector(".count")).toBeNull();
    expect(app.needsYou.waiting).toBeUndefined();
  });

  for (const kind of [
    "intent.added",
    "run.settled",
    "triage.pending",
    "report.review_failed",
    "plan.question.asked",
    "constraint.judged",
    "goal.ended",
  ])
    test(`a ${kind} record moves it on another screen, and a burst is one read`, async () => {
      const { app, fake, clock } = await rail([]);
      expect(app.navItem).toBe("goals");
      await caughtUp(fake);
      const before = fake.countOf("needsYou");
      list(fake, [APPROVAL]);
      fake.watch.send(record(kind));
      fake.watch.send(record(kind));
      await settle();
      expect(timers(clock)).toHaveLength(1);
      await refreshed(clock);
      expect([
        fake.countOf("needsYou") - before,
        text(item()?.querySelector(".count") ?? null),
      ]).toEqual([1, "1"]);
    });

  test("a session the server let go moves it: its question is asked by nobody now", async () => {
    const { app, fake, clock } = await rail([AGENT_QUESTION]);
    await caughtUp(fake);
    list(fake, []);
    fake.watch.send({
      _tag: "connection",
      state: "closed",
      detail: "",
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      importId: null,
      at: 1,
    });
    await settle();
    expect(timers(clock)).toHaveLength(1);
    await refreshed(clock);
    expect(app.needsYou.waiting).toBe(0);
  });

  test("a saved goal setting reads it again: Plan automatically decides what is paused for you", async () => {
    const { app, fake } = await rail([PAUSED]);
    await app.goalSettings.loadGoal("goal_1");
    list(fake, []);
    await app.goalSettings.saveGoal(goalSettingsView({}).settings);
    await settle();
    expect(app.needsYou.waiting).toBe(0);
  });

  test("a gap in the feed reads it, and the constraints, again", async () => {
    const { fake, clock } = await rail([]);
    await caughtUp(fake);
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    list(fake, [APPROVAL]);
    const constraints = fake.countOf("constraints");
    clock.fire();
    await settle();
    await caughtUp(fake);
    await settle();
    expect(text(item()?.querySelector(".count") ?? null)).toBe("1");
    expect(fake.countOf("constraints")).toBe(constraints + 1);
  });
});

describe("the lists of targets", () => {
  const targets = (fake: FakeServer) => {
    fake.onTargets = () =>
      ok(
        ["acme-corp", "shop", "broken", "calm"].map((id) =>
          targetSummary({ id, name: id }),
        ),
      );
    // `broken` could not be read: it is left out.
    fake.onNeedsYouCounts = () =>
      ok({
        targets: [
          { targetId: "acme-corp", waiting: 9 },
          { targetId: "shop", waiting: 4 },
          { targetId: "calm", waiting: 0 },
        ],
      });
  };
  const numbers = (within: string): readonly string[] =>
    [...document.querySelectorAll<HTMLElement>(`${within} [data-waiting]`)].map(
      (each) => each.dataset["waiting"] ?? "",
    );

  test("All targets shows each one's number, none at 0 or for one that was not read", async () => {
    const { app } = await open([APPROVAL], [GOAL], targets);
    app.toAllTargets();
    await settle();
    mounted.push(mountInto(Welcome, { app }));
    await settle();
    // The open target's own list is newer than the counts.
    expect(numbers(".rows")).toEqual(["1", "4"]);
  });

  test("the target picker reads them as it opens; a failed read shows none", async () => {
    const { fake } = await open([APPROVAL], [GOAL], targets).then((opened) => {
      mounted.push(mountInto(TitleBar, { app: opened.app }));
      return opened;
    });
    await settle();
    expect(fake.countOf("needsYouCounts")).toBe(0);
    const picker = document.querySelector<HTMLElement>(
      '[aria-label^="Switch target"], [title="acme-corp"]',
    );
    const trigger = picker?.closest("button") ?? picker;
    if (trigger === null || trigger === undefined) throw new Error("no picker");
    click(trigger);
    await settle();
    await settle();
    expect(fake.countOf("needsYouCounts")).toBe(1);
    expect(numbers(".option")).toEqual(["1", "4"]);
    click(trigger);
    await settle();
    fake.onNeedsYouCounts = () => unreachable("offline");
    click(trigger);
    await settle();
    await settle();
    expect(numbers(".option")).toEqual(["1"]);
  });
});

describe("the section", () => {
  test("Target draws the page for it", async () => {
    const { app } = await open([APPROVAL]);
    app.toSection("needs-you");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    expect(order()).toEqual([APPROVAL.key]);
  });
});
