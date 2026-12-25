/**
 * An intent the planner closed (A9 H4d2, bug-forge C1 fix 1, M3): the main agent's call in
 * a box credited to it, with Reopen inside the box, then the attempts it cited — each with
 * its outcome, its conditions, whose intent it was and a Transcript ↗ — and no raw ids and
 * no Workers table.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalView, IntentView, PlanRoundView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  intentView,
  ok,
  planRoundView,
} from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

type Attempt = IntentView["attemptList"][number];

const attempt = (over: Partial<Attempt>): Attempt => ({
  attemptId: "att_1",
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: "gpt-5.6-sol", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 20 * 60_000,
  result: "negative",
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
  ...over,
});

/** The intent whose attempts the planner cites. */
const TESTED = intentView({
  intentId: "int_1",
  question: "Does the billing summary take the account from the token?",
  status: "completed_negative",
  attempts: 2,
  attemptList: [
    attempt({
      attemptId: "att_6",
      number: 1,
      conditions: "customer account · lab · read-only",
    }),
    attempt({
      attemptId: "att_7",
      number: 2,
      conditions: "partner account · lab · read-only",
    }),
  ],
});
const CLOSED = intentView({
  intentId: "int_2",
  question: "Does the billing page read the account from the URL path?",
  status: "closed_by_planner",
  // As `close_draft` writes it: the promotion's note is the closure's reason.
  promotion: {
    roundId: "rnd_4",
    draftId: "drf_2",
    note: "Attempts 1 and 2 of the billing summary test exactly this.",
    approvalReason: null,
    approvalBy: null,
  },
  closure: {
    roundId: "rnd_4",
    attemptIds: ["att_7", "att_6"],
    conditions: "customer and partner accounts, lab, read-only",
    reason: "Attempts 1 and 2 of the billing summary test exactly this.",
    closedAt: AT,
  },
});
const REJECTED = intentView({
  intentId: "int_3",
  question: "Is the account taken from the legacy cookie?",
  status: "rejected",
  rejection: { reason: "Out of scope.", at: AT },
});

const open = async (
  over: Partial<GoalView> = {},
  rounds: readonly PlanRoundView[] = [],
  closed: IntentView = CLOSED,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onGoalRounds = () => ok({ rounds: [...rounds] });
  const goal = goalView({ goalId: "goal_1", status: "running", ...over });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [TESTED, closed, REJECTED] });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "intents");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

const details = (intentId: string): Element | null =>
  document.getElementById(`intent-details-${intentId}`);

describe("closed by planner (A9 H4d2)", () => {
  test("the box credits the main agent, says it is not a test result, and holds Reopen", async () => {
    const { app } = await open();
    app.intentExpanded = "int_2";
    await settle();
    const box = details("int_2")?.querySelector(".box.closed") ?? null;
    const words = text(box);
    expect(words).toContain("Closed by planner · cites 2 attempts");
    expect(words).toContain(
      "“Attempts 1 and 2 of the billing summary test exactly this.” — Main agent.",
    );
    expect(words).toContain(
      "— Main agent. Under: customer and partner accounts, lab, read-only. This is the planner's call, not a test result of this intent.",
    );
    expect(
      [...(box?.querySelectorAll("button") ?? [])].map((each) => text(each)),
    ).toEqual(["Reopen"]);
  });

  /** Review 2's survivors W13 and W15 (fix 2, L3): the closing round is named, by number, twice. */
  test("names the closing round on the Generated in line and in the box's credit", async () => {
    // With no promotion, as a draft closed before it was ever promoted: the round is the
    // closure's.
    const { app } = await open(
      {},
      [planRoundView({ roundId: "rnd_4", number: 4 })],
      { ...CLOSED, promotion: null },
    );
    app.intentExpanded = "int_2";
    await settle();
    expect(
      text(details("int_2")?.querySelector(".generated") ?? null),
    ).toContain("Generated in Round 4 · Main agent");
    expect(
      text(details("int_2")?.querySelector(".box.closed") ?? null),
    ).toContain("— Main agent, round 4. Under:");
  });

  test("the reason is said once, in the box, not again on the Generated in line (fix 2, nit)", async () => {
    const { app } = await open();
    app.intentExpanded = "int_2";
    await settle();
    const words = text(details("int_2"));
    expect(
      words.split("Attempts 1 and 2 of the billing summary test exactly this.")
        .length - 1,
    ).toBe(1);
    expect(
      text(details("int_2")?.querySelector(".generated") ?? null),
    ).not.toContain("billing summary");
  });

  test("lists each cited attempt with its outcome, conditions, intent and Transcript ↗, and no ids", async () => {
    const { app } = await open();
    app.intentExpanded = "int_2";
    await settle();
    const root = details("int_2");
    expect(text(root)).toContain(
      "Cited attempts · and the conditions they tested",
    );
    const rows = [
      ...(root?.querySelectorAll<HTMLElement>("li.cited") ?? []),
    ].map((each) => text(each));
    expect(rows).toEqual([
      "Attempt 2 − Negative partner account · lab · read-only · of another intent · Server default › gpt-5.6-sol 20 min Transcript",
      "Attempt 1 − Negative customer account · lab · read-only · of another intent · Server default › gpt-5.6-sol 20 min Transcript",
    ]);
    const links = [
      ...(root?.querySelectorAll<HTMLAnchorElement>(
        "li.cited a.transcript-link",
      ) ?? []),
    ].map((each) => each.getAttribute("href"));
    // Each under its own intent's page (bug-forge C3, A12): the cited attempts are int_1's.
    expect(links).toEqual([
      "/t/acme-corp/goals/goal_1/intents/int_1/attempts/att_7",
      "/t/acme-corp/goals/goal_1/intents/int_1/attempts/att_6",
    ]);
    // No raw attempt ids on screen, and no Workers table for an intent that never ran.
    expect(text(root)).not.toContain("att_");
    expect(text(root)).not.toContain("Workers");
  });

  /** Withdrawn while it waited (round intentorder): the round's promotion stays its own. */
  const WITHDRAWN = intentView({
    ...CLOSED,
    promotion: {
      ...(CLOSED.promotion as NonNullable<IntentView["promotion"]>),
      note: "Worth one worker.",
    },
    closure: {
      roundId: "rnd_4",
      attemptIds: [],
      conditions: "",
      reason: "Attempt 7 showed the summary takes the account from the token.",
      closedAt: AT,
    },
  });
  const ROUND_4 = [planRoundView({ roundId: "rnd_4", number: 4 })];

  test("a withdrawn intent says it never started, by which round and why, and cites nothing (round intentorder)", async () => {
    const { app } = await open({}, ROUND_4, WITHDRAWN);
    app.intentExpanded = "int_2";
    await settle();
    const box = details("int_2")?.querySelector(".box.closed") ?? null;
    expect(text(box)).toBe(
      "Closed by planner · withdrawn before it started “Attempt 7 showed the summary takes the account from the token.” — Main agent, round 4. This is the planner's call, not a test result of this intent. Reopen makes it eligible, so a worker tests it. Reopen",
    );
    expect(text(details("int_2"))).not.toContain("Cited attempts");
    // The note it was created with is still its own.
    expect(
      text(details("int_2")?.querySelector(".generated") ?? null),
    ).toContain("Worth one worker.");
  });

  test("a withdrawn intent that cites an attempt lists it, with no word of conditions tested", async () => {
    const { app } = await open({}, ROUND_4, {
      ...WITHDRAWN,
      closure: {
        ...(WITHDRAWN.closure as NonNullable<IntentView["closure"]>),
        attemptIds: ["att_7"],
      },
    });
    app.intentExpanded = "int_2";
    await settle();
    const root = details("int_2");
    expect(text(root?.querySelector(".box.closed") ?? null)).toContain(
      "Closed by planner · withdrawn before it started · cites 1 attempt",
    );
    expect(root?.querySelectorAll("li.cited")).toHaveLength(1);
    expect(text(root)).toContain("Cited attempts");
    expect(text(root)).not.toContain("and the conditions they tested");
  });

  test("Reopen in the box reopens it", async () => {
    const { app, fake } = await open();
    app.intentExpanded = "int_2";
    await settle();
    click(
      details("int_2")?.querySelector(".box.closed button") ?? document.body,
    );
    await settle();
    expect(fake.calls.some((each) => each.method === "reopenIntent")).toBe(
      true,
    );
  });

  test("an ended goal's closed intent offers no Reopen", async () => {
    const { app } = await open({ status: "ended", endedAt: AT });
    app.intentExpanded = "int_2";
    await settle();
    expect(details("int_2")?.querySelector(".box.closed button")).toBeNull();
  });

  test("a rejected intent draws no Workers table either (H4c)", async () => {
    const { app } = await open();
    app.intentExpanded = "int_3";
    await settle();
    expect(text(details("int_3"))).not.toContain("Workers");
  });
});
