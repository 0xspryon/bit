/**
 * Where the records bar's notices live now (bug-forge C1 fix 1, M1).
 *
 * The bar at the foot of every target page was the only place three things showed: the live
 * feed broken, attempts with an unknown outcome, and attempts startup recovery reconciled
 * after a restart. Without it: a quiet title-bar chip while the feed is down, and the
 * attempts said where the work is — the Goals list row, the goal's Overview, and the
 * Intents tab's row and attempt.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalView, IntentView, TargetView } from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import type { GoalTab } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalNeeds,
  goalView,
  intentView,
  liveCursor,
  liveItem,
  ok,
  targetSummary,
  targetView,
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
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 60_000,
  result: null,
  observationCount: 0,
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

/** An open intent whose only attempt the server could not settle after a restart. */
const LOST = intentView({
  intentId: "intent-lost",
  question: "Does the coupon endpoint replay a used code?",
  status: "open",
  attempts: 1,
  attemptList: [
    attempt({
      attemptId: "att_lost",
      status: "uncertain",
      endedAt: null,
    }),
  ],
});
/** A finished intent whose attempt recovery settled from what the harness said. */
const SETTLED = intentView({
  intentId: "intent-settled",
  question: "Does the refund route check the order's owner?",
  status: "completed_negative",
  attempts: 1,
  attemptList: [attempt({ attemptId: "att_settled", result: "negative" })],
});

const RECOVERIES: TargetView["recoveries"] = [
  {
    attemptId: "att_lost",
    intentId: "intent-lost",
    goalId: "goal_1",
    status: "uncertain",
    disposition: "uncertain",
    observedStatus: "missing",
    detail: "the harness does not know session ses_1: not found",
    reconciledAt: AT,
  },
  {
    attemptId: "att_settled",
    intentId: "intent-settled",
    goalId: "goal_1",
    status: "succeeded",
    disposition: "settled",
    observedStatus: "succeeded",
    detail: "session ses_2 reported outcome 'succeeded'",
    reconciledAt: AT,
  },
];

const open = async (
  options: {
    readonly goal?: Partial<GoalView>;
    readonly tab?: GoalTab;
    readonly listOnly?: boolean;
    readonly recoveries?: TargetView["recoveries"];
    readonly intents?: readonly IntentView[];
  } = {},
): Promise<{ app: App; fake: FakeServer; clock: FakeCountdown }> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    unknownOutcomes: 1,
    attention: goalNeeds({ outcome_unknown: 1 }, 1),
    ...options.goal,
  });
  fake.onTarget = () =>
    ok({
      ...targetView(targetSummary()),
      recoveries: [...(options.recoveries ?? RECOVERIES)],
    });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () =>
    ok({ intents: [...(options.intents ?? [LOST, SETTLED])] });
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  if (options.listOnly !== true) app.openGoal("goal_1", options.tab);
  app.intentsFinishedOpen = true;
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake, clock };
};

describe("unknown and reconciled attempts are said where the work is", () => {
  test("the Goals list row counts the intents whose outcome is unknown among what needs you", async () => {
    await open({ listOnly: true });
    const row = text(document.querySelector("tr.row"));
    expect(row).toContain("Needs you · 1: outcome unknown on 1 intent");
    // A settled reconciliation is not news on the list; it is on the goal.
    expect(row).not.toContain("reconciled");
  });

  test("a goal with none says nothing of it", async () => {
    await open({
      listOnly: true,
      goal: { unknownOutcomes: 0, attention: goalNeeds({}) },
      recoveries: [],
    });
    expect(text(document.querySelector("tr.row"))).not.toContain("unknown");
  });

  test("an attempt the harness still runs unsupervised is on the row", async () => {
    await open({
      listOnly: true,
      goal: { unknownOutcomes: 0 },
      recoveries: [
        {
          attemptId: "att_live",
          intentId: "intent-lost",
          goalId: "goal_1",
          status: "running",
          disposition: "still_running",
          observedStatus: "running",
          detail: "",
          reconciledAt: AT,
        },
      ],
    });
    expect(text(document.querySelector("tr.row"))).toContain(
      "1 running unsupervised after a restart",
    );
  });

  test("Overview names each intent to check, and what recovery found, linking to the attempt", async () => {
    await open({ tab: "overview" });
    const check = document.querySelector("section.check");
    const words = text(check);
    expect(words).toContain("Outcome unknown on 1 intent");
    expect(words).toContain(LOST.question);
    expect(words).toContain(
      "Attempt 1 · Reconciled after a restart: its outcome is unknown.",
    );
    expect(words).toContain("1 attempt reconciled after a restart");
    expect(words).toContain(SETTLED.question);
    expect(words).toContain(
      "Reconciled after a restart: succeeded, from what the harness reported.",
    );
    const links = [
      ...(check?.querySelectorAll<HTMLAnchorElement>("a.check-row") ?? []),
    ].map((each) => each.getAttribute("href"));
    expect(links).toEqual([
      "/t/acme-corp/goals/goal_1/intents?intent=intent-lost&attempt=att_lost",
      "/t/acme-corp/goals/goal_1/intents?intent=intent-settled&attempt=att_settled",
    ]);
  });

  test("Overview's link opens the intent with that attempt", async () => {
    const { app } = await open({ tab: "overview" });
    click(document.querySelector("section.check a.check-row") ?? document.body);
    await settle();
    expect(app.openGoalTab).toBe("intents");
    expect(app.intentExpanded).toBe("intent-lost");
    // With that attempt in view, not just its intent (review 2's W14, fix 2 L3): its card
    // takes focus.
    for (let frame = 0; frame < 5; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await settle();
    }
    expect(document.activeElement?.getAttribute("data-attempt")).toBe(
      "att_lost",
    );
  });

  test("Overview says nothing when nothing needs a look", async () => {
    await open({
      tab: "overview",
      goal: { unknownOutcomes: 0 },
      recoveries: [],
      intents: [SETTLED],
    });
    expect(document.querySelector("section.check")).toBeNull();
  });

  test("on the Intents tab the open intent is not just Open, and its attempt says what recovery found", async () => {
    const { app } = await open({ tab: "intents" });
    const status = (intentId: string) =>
      text(
        document.querySelector(`tr[data-intent="${intentId}"] .status-cell`),
      );
    expect(status("intent-lost")).toContain("outcome unknown · last attempt");
    expect(status("intent-settled")).toContain("reconciled after a restart");
    app.intentExpanded = "intent-lost";
    await settle();
    const line = document.querySelector(
      '[data-attempt="att_lost"] .recovery-line',
    );
    expect(text(line)).toContain(
      "Reconciled after a restart: its outcome is unknown. Its old write access is cut off, and no prompt was replayed. Harness: the harness does not know session ses_1: not found.",
    );
  });
});

describe("the live feed's state, without the bar", () => {
  test("a quiet title-bar chip while the feed is down, gone once it is back", async () => {
    const { fake } = await open({ tab: "intents" });
    const right = () => text(document.querySelector(".titlebar .right"));
    expect(right()).not.toContain("Live feed reconnecting");
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    expect(right()).toContain("Live feed reconnecting…");
    expect(
      document.querySelector(".titlebar .chip.feed")?.getAttribute("title"),
    ).toContain("cannot be replayed");
  });

  test("back after a gap, the goal's lists are read again, so a restart's recovery shows", async () => {
    const { fake, clock } = await open({ tab: "intents" });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const counts = () => [
      fake.countOf("goals"),
      fake.countOf("goal"),
      fake.countOf("intents"),
    ];
    // A first catch-up re-reads none of them: nothing was missed.
    const first = counts();
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    clock.fire();
    await settle();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const after = counts();
    expect(after.map((count, index) => count - (first[index] ?? 0))).toEqual([
      1, 1, 1,
    ]);
    expect(text(document.querySelector(".titlebar .right"))).not.toContain(
      "Live feed reconnecting",
    );
  });
});

/**
 * Review 2's surviving mutants W04, W07 and W09 (bug-forge C1 fix 2, L3): each line is about
 * one goal, or one target's feed, and another's must not reach it.
 */
describe("each notice is about its own goal and its own feed", () => {
  /** Another goal's attempts, which startup recovery settled or found still running. */
  const ELSEWHERE: TargetView["recoveries"] = [
    {
      attemptId: "att_elsewhere_settled",
      intentId: "intent-elsewhere",
      goalId: "goal_2",
      status: "succeeded",
      disposition: "settled",
      observedStatus: "succeeded",
      detail: "session ses_9 reported outcome 'succeeded'",
      reconciledAt: AT,
    },
    {
      attemptId: "att_elsewhere_running",
      intentId: "intent-elsewhere",
      goalId: "goal_2",
      status: "running",
      disposition: "still_running",
      observedStatus: "running",
      detail: "",
      reconciledAt: AT,
    },
  ];

  test("Overview counts only this goal's reconciled attempts (W04)", async () => {
    await open({
      tab: "overview",
      recoveries: [...RECOVERIES, ...ELSEWHERE],
    });
    const words = text(document.querySelector("section.check"));
    expect(words).toContain("1 attempt reconciled after a restart");
    expect(words).not.toContain("2 attempts reconciled");
    expect(words).not.toContain("ses_9");
  });

  test("the Goals row counts only its own goal's unsupervised attempts (W07)", async () => {
    await open({
      listOnly: true,
      goal: { unknownOutcomes: 0 },
      recoveries: ELSEWHERE,
    });
    expect(text(document.querySelector("tr.row"))).not.toContain(
      "unsupervised",
    );
  });

  test("the feed chip is about the target on screen, not another target's feed (W09)", async () => {
    const { app } = await open({ tab: "intents" });
    const right = () => text(document.querySelector(".titlebar .right"));
    app.liveReconnecting = true;
    app.liveTargetId = "another-target";
    await settle();
    expect(right()).not.toContain("Live feed reconnecting");
    // The same state on this target's feed is the chip: the guard is what kept it away.
    app.liveTargetId = app.viewTargetId;
    await settle();
    expect(right()).toContain("Live feed reconnecting…");
  });
});

/**
 * Bug-forge C1 fix 2, L1: an attempt started or settled outside this tab — through the API,
 * by the goal loop, in another tab — moves a goal's row, so the open Goals list is read
 * again on its record, once for a burst of them.
 */
describe("the Goals list follows the record", () => {
  const goalsTimer = (clock: FakeCountdown) =>
    clock.live.find((armed) => armed.ms === GOALS_REFRESH_MS);

  test("an attempt started elsewhere refreshes what the row says needs you", async () => {
    const { fake, clock } = await open({
      listOnly: true,
      goal: { attention: goalNeeds({ outcome_unknown: 2 }, 2) },
    });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(text(document.querySelector("tr.row"))).toContain(
      "Needs you · 2: outcome unknown on 2 intents",
    );
    const before = fake.countOf("goals");
    fake.onGoals = () =>
      ok({
        goals: [
          goalView({
            goalId: "goal_1",
            status: "running",
            attention: goalNeeds({ outcome_unknown: 1 }, 1),
          }),
        ],
      });
    // A burst: one re-read for all of it.
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, kind: "run.started" }),
    );
    fake.watch.send(
      liveItem({ id: "record:e2", sequence: 2, kind: "intent.chain" }),
    );
    await settle();
    expect(fake.countOf("goals")).toBe(before);
    expect(
      clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS),
    ).toHaveLength(1);
    goalsTimer(clock)?.fire();
    await settle();
    expect(fake.countOf("goals")).toBe(before + 1);
    expect(text(document.querySelector("tr.row"))).toContain(
      "Needs you · 1: outcome unknown on 1 intent",
    );
  });

  test("the goal picker reads the goals again when it opens, and follows them while it is open", async () => {
    const { app, fake, clock } = await open({ tab: "overview" });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = fake.countOf("goals");
    // Closed, on a goal's page: another goal's change reads nothing.
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, kind: "intent.added" }),
    );
    await settle();
    goalsTimer(clock)?.fire();
    await settle();
    expect(fake.countOf("goals")).toBe(before);
    app.setGoalPicker(true);
    await settle();
    expect(fake.countOf("goals")).toBe(before + 1);
    fake.watch.send(
      liveItem({ id: "record:e2", sequence: 2, kind: "intent.added" }),
    );
    await settle();
    goalsTimer(clock)?.fire();
    await settle();
    expect(fake.countOf("goals")).toBe(before + 2);
  });

  test("a goal's pause, resume or end is read on the list too", async () => {
    const { fake, clock } = await open({ listOnly: true });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = fake.countOf("goals");
    fake.watch.send(
      liveItem({
        id: "record:e1",
        sequence: 1,
        kind: "goal.paused",
        goalStatus: { goalId: "goal_1", status: "paused" },
      }),
    );
    await settle();
    goalsTimer(clock)?.fire();
    await settle();
    expect(fake.countOf("goals")).toBe(before + 1);
  });

  /** C1 review 3, L-b (bug-forge C2): an intent's record and a run settling each re-read the list. */
  for (const kind of [
    "intent.added",
    "run.settled",
    // Round intentgroups: what a goal needs the operator for moves with these too.
    "triage.pending",
    "report.review_failed",
    "plan.question.asked",
  ]) {
    test(`a ${kind} record re-reads the list once`, async () => {
      const { fake, clock } = await open({ listOnly: true });
      fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
      await settle();
      const before = fake.countOf("goals");
      fake.watch.send(liveItem({ id: "record:e1", sequence: 1, kind }));
      await settle();
      expect(goalsTimer(clock)).toBeDefined();
      goalsTimer(clock)?.fire();
      await settle();
      expect(fake.countOf("goals")).toBe(before + 1);
    });
  }

  test("records that move no row, narration, and history re-read nothing", async () => {
    const { fake, clock } = await open({ listOnly: true });
    // History, before the feed has caught up.
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, kind: "run.settled" }),
    );
    await settle();
    expect(goalsTimer(clock)).toBeUndefined();
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    fake.watch.send(
      liveItem({ id: "record:e2", sequence: 2, kind: "observation.recorded" }),
    );
    fake.watch.send(
      liveItem({
        id: "activity:3",
        origin: "activity",
        sequence: null,
        kind: "intent.added",
      }),
    );
    await settle();
    expect(goalsTimer(clock)).toBeUndefined();
  });

  test("on a goal's own page the list is not read", async () => {
    const { fake, clock } = await open({ tab: "overview" });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, kind: "run.settled" }),
    );
    await settle();
    expect(goalsTimer(clock)).toBeUndefined();
  });
});

/** Review 2's survivors W03 and W10 (bug-forge C1 fix 2, L3). */
describe("an unknown outcome is said without the intents or the recovery row", () => {
  test("Overview takes the server's count while the intents do not show it (W03)", async () => {
    await open({
      tab: "overview",
      goal: { unknownOutcomes: 1 },
      intents: [SETTLED],
    });
    expect(text(document.querySelector("section.check"))).toContain(
      "Outcome unknown on 1 intent",
    );
  });

  test("an uncertain newest attempt with no recovery row still says how it stands (W10)", async () => {
    const { app } = await open({ tab: "intents", recoveries: [] });
    app.intentExpanded = "intent-lost";
    await settle();
    expect(
      text(document.querySelector('[data-attempt="att_lost"] .recovery-line')),
    ).toContain("bit could not learn how this attempt ended.");
  });
});
