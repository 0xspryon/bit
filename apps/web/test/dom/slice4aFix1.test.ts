/**
 * Goal-loop slice 4a, fix round 1, in a DOM: where focus goes after the slice's actions
 * (M1), the stepper's and stage tabs' keyboard (L7), the marker of a stage that has not
 * opened (L1), the Briefing tab's Copy (L2), row buttons' names (L8), a refused slug (L9)
 * and the editor's ··· menu (decision 5).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  type GoalView,
  type IntentView,
  type PlanRoundView,
  type RoundStageView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalBriefingView,
  goalView,
  intentView,
  ok,
  planRoundStarted,
  planRoundView,
  runningRound,
} from "../fakeServer";
import { click, focused, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

/** The focused element's own words: its accessible name, else its text. */
const focusedName = (): string => {
  const element = document.activeElement;
  if (element === null) return "nothing";
  return element.getAttribute("aria-label") ?? text(element);
};

const byLabel = (label: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(
    `[aria-label="${CSS.escape(label)}"]`,
  );
  if (found === null) throw new Error(`no control labelled "${label}"`);
  return found;
};

const byText = (label: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>("button, a")].find(
    (each) => text(each) === label,
  );
  if (found === undefined) throw new Error(`no control "${label}"`);
  return found;
};

const AT = 1_700_000_000_000;

const stage = (over: Partial<RoundStageView>): RoundStageView => ({
  stage: 1,
  kind: "challenger",
  definitionId: "challenger",
  brief: "Narrow each draft.",
  requested: { harness: "pi", model: "gpt-6.1-terra", thinking: null },
  ran: {
    instanceId: "pi",
    providerId: "openai",
    modelId: "gpt-6.1-terra",
    thinking: null,
  },
  status: "done",
  failure: null,
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 1,
  drafts: 0,
  suggestions: 0,
  given: { drafts: 0, suggestions: 0 },
  messageChars: 1_000,
  safetyStops: [],
  check: null,
  recordedEnd: null,
  ...over,
});

/** A round mid-chain: Challenger 1 saved two drafts, Challenger 2 runs, the main waits. */
const RUNNING: PlanRoundView = planRoundView({
  roundId: "rnd_2",
  number: 2,
  status: "running",
  endedAt: null,
  disposition: null,
  dispositionRationale: null,
  stages: [
    stage({ stage: 1, drafts: 2, suggestions: 1 }),
    stage({
      stage: 2,
      status: "running",
      endedAt: null,
      given: { drafts: 2, suggestions: 1 },
    }),
    stage({
      stage: 3,
      kind: "main",
      definitionId: "main-agent",
      brief: "",
      status: "waiting",
      ran: null,
      harnessSessionId: null,
      startedAt: null,
      endedAt: null,
    }),
  ],
});

const openPlanner = async (
  goal: GoalView,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  let stopped = false;
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onGoalRounds = () =>
    ok({
      rounds: [
        stopped
          ? { ...RUNNING, status: "interrupted" as const, endedAt: AT + 5 }
          : RUNNING,
      ],
    });
  fake.onRounds = () =>
    ok(stopped ? [] : [runningRound({ roundId: "rnd_2", stage: 2 })]);
  const stop = fake.onStopRound;
  fake.onStopRound = (...args) => {
    stopped = true;
    return stop(...args);
  };
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "planner");
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

describe("the Planner tab after fix 1", () => {
  test("Stop round puts focus on Plan next once the round is stopped (M1)", async () => {
    const { fake } = await openPlanner(
      goalView({ goalId: "goal_1", status: "running" }),
    );
    const stop = byLabel("Stop round 2");
    stop.focus();
    click(stop);
    await settle();
    await settle();
    expect(fake.calls.some((each) => each.method === "stopRound")).toBe(true);
    expect(focusedName()).toBe("Plan next");
  });

  test("on a paused goal, with no Plan next, Stop round puts focus on the round's heading (M1)", async () => {
    await openPlanner(goalView({ goalId: "goal_1", status: "paused" }));
    click(byLabel("Stop round 2"));
    await settle();
    await settle();
    expect(document.activeElement?.closest("h3")).not.toBeNull();
    expect(text(document.activeElement)).toContain("Round 2");
  });

  test("the agents are a tablist: the arrows, Home and End move focus and the details, Enter selects, Esc closes (L7, A25)", async () => {
    await openPlanner(goalView({ goalId: "goal_1", status: "running" }));
    const row = document.querySelector('[aria-label="Agents of this round"]');
    expect(row?.getAttribute("role")).toBe("tablist");
    const chosen = () =>
      document.querySelector('.step[aria-selected="true"]')?.id;
    const shown = () => text(document.querySelector("#agent-details .name"));
    // The running agent is the one shown, and the only tab stop.
    expect(
      [...(row?.querySelectorAll('[role="tab"]') ?? [])]
        .map((each) => `${each.id}:${String(each.getAttribute("tabindex"))}`)
        .join(","),
    ).toBe("stage-step-1:-1,stage-step-2:0,stage-step-3:-1");
    document.getElementById("stage-step-2")?.focus();
    press("ArrowRight");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-3");
    expect(shown()).toBe("Main agent");
    expect(chosen()).toBe("stage-step-2");
    press("Home");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-1");
    press("ArrowLeft");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-3");
    press("Escape");
    await settle();
    expect(document.querySelector("#agent-details")).toBeNull();
    expect(document.activeElement?.id).toBe("stage-step-3");
    // Enter on a button is its click.
    click(document.activeElement as Element);
    await settle();
    expect(chosen()).toBe("stage-step-3");
  });

  test("the stage tabs share the round's toolbar with Stop round, and take the arrows too (L7, L12)", async () => {
    await openPlanner(goalView({ goalId: "goal_1", status: "running" }));
    const toolbar = document.querySelector(".toolbar");
    expect(text(toolbar)).toContain("Transcript");
    expect(text(toolbar)).toContain("Stop round");
    document.getElementById("stage-tab-transcript")?.focus();
    press("ArrowRight");
    await settle();
    expect(document.activeElement?.id).toBe("stage-tab-drafts");
    press("End");
    await settle();
    expect(document.activeElement?.id).toBe("stage-tab-briefing");
    expect(
      [...document.querySelectorAll('.stage-tabs [role="tab"]')]
        .map((each) => String(each.getAttribute("tabindex")))
        .join(","),
    ).toBe("-1,-1,0");
    press("ArrowRight");
    await settle();
    expect(document.activeElement?.id).toBe("stage-tab-transcript");
  });

  test("a stage that has not opened is given what the stages before it saved (L1)", async () => {
    await openPlanner(goalView({ goalId: "goal_1", status: "running" }));
    document.getElementById("stage-step-3")?.focus();
    await settle();
    expect(text(document.querySelector("#agent-details"))).toContain(
      "Main agent waiting Its turn has not come. Definition main-agent",
    );
    expect(text(document.querySelector("#agent-details"))).toContain(
      "Also given 2 drafts, 1 suggestion",
    );
  });
});

describe("Approve and Reopen on the Intents tab (M1, L8)", () => {
  const openIntents = async (
    intent: IntentView,
  ): Promise<{ app: App; fake: FakeServer }> => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onIntents = () => ok({ intents: [intent] });
    // The server answers the moved intent, open and otherwise as it was.
    fake.onApproveIntent = () => ok({ ...intent, status: "open" });
    fake.onReopenIntent = () =>
      ok({ ...intent, status: "open", closure: null });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "intents");
    // Finished is folded until it is opened (round intentgroups).
    app.intentsFinishedOpen = true;
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    return { app, fake };
  };

  /** Opens the row's actions menu (H4e) and picks one entry by its words. */
  const pick = async (entry: string) => {
    click(byLabel("Intent actions"));
    await settle();
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((each) => (each.textContent ?? "").trim() === entry);
    if (item === undefined) throw new Error(`no menu entry ${entry}`);
    click(item);
    await settle();
    await settle();
  };

  test("Approve on the row settles it and puts focus on that row's menu (slice 5a)", async () => {
    const question = "Does a second cart reuse SAVE10?";
    const { fake } = await openIntents(
      intentView({
        intentId: "int_1",
        question,
        status: "proposed",
        needsYou: [{ kind: "approval", subjectId: "int_1", since: AT }],
      }),
    );
    click(byLabel(`Approve: ${question}`));
    await settle();
    await settle();
    expect(fake.calls.some((each) => each.method === "approveIntent")).toBe(
      true,
    );
    expect(focusedName()).toBe("Intent actions");
    // The menu now offers what an open intent can take.
    click(byLabel("Intent actions"));
    await settle();
    const entries = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].map((each) => (each.textContent ?? "").trim());
    expect(entries).toEqual([
      "Run this intent",
      "Suggest a worker…",
      "Reject…",
    ]);
  });

  test("Reopen from the row's menu reopens a planner-closed intent", async () => {
    const question = "The billing page reads the account from the path.";
    const { fake } = await openIntents(
      intentView({
        intentId: "int_2",
        question,
        status: "closed_by_planner",
        closure: {
          roundId: "rnd_1",
          attemptIds: ["att_6"],
          conditions: "lab",
          reason: "attempt 6 tests this",
          closedAt: AT,
        },
      }),
    );
    await pick("Reopen");
    expect(fake.calls.some((each) => each.method === "reopenIntent")).toBe(
      true,
    );
    expect(focusedName()).toBe("Intent actions");
  });
});

describe("the Briefing tab's Copy (L2)", () => {
  const openBriefing = async (): Promise<void> => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onGoalBriefing = (_b, targetId, goalId) =>
      ok(goalBriefingView({ targetId, goalId, rendered: "# Briefing\nall" }));
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "briefing");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
  };

  const withClipboard = async (
    writeText: (text: string) => Promise<void>,
    body: () => Promise<void>,
  ): Promise<void> => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await body();
    } finally {
      if (original === undefined)
        Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", original);
    }
  };

  test("a copy that worked says so, with the count", async () => {
    const written: string[] = [];
    await withClipboard(
      (value) => {
        written.push(value);
        return Promise.resolve();
      },
      async () => {
        await openBriefing();
        click(byText("Copy"));
        await settle();
        expect(written).toEqual(["# Briefing\nall"]);
        expect(text(document.querySelector(".copy-status"))).toBe(
          "Copied the briefing: 14 characters.",
        );
      },
    );
  });

  test("a refused copy says so, and what to do instead", async () => {
    await withClipboard(
      () => Promise.reject(new Error("denied")),
      async () => {
        await openBriefing();
        click(byText("Copy"));
        await settle();
        expect(text(document.querySelector(".copy-status"))).toBe(
          "Couldn't copy: this browser refused the clipboard. Select the text below and copy it instead.",
        );
      },
    );
  });
});

describe("the Briefing tab's what changed (slice 6c §6, goal port D1; one text since goal port G2)", () => {
  test("shows the server's one rendered text — what changed inside it, where a round's task carries it — and that each observation is one line with its record a read away (thin briefing 2)", async () => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onGoalBriefing = (_b, targetId, goalId) =>
      ok(
        goalBriefingView({
          targetId,
          goalId,
          rendered:
            "# Briefing\n\n## Why this round started and what changed\n\nWHAT CHANGED SINCE ROUND 1 BEGAN\n\nObservations recorded (1)\n- obs_2 (intent int_1) · positive — SAVE10 twice\n\n- [obs_1#u0] addressed with evidence by obs_2 (positive)",
          observationCount: 2,
        }),
      );
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "briefing");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    const blocks = [...document.querySelectorAll("pre.rendered")].map((each) =>
      text(each),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("WHAT CHANGED SINCE ROUND 1 BEGAN");
    expect(blocks[0]).toContain("obs_2 (intent int_1) · positive");
    expect(blocks[0]).toContain(
      "[obs_1#u0] addressed with evidence by obs_2 (positive)",
    );
    expect(document.querySelector("#briefing-changed")).toBeNull();
    // Thin briefing 2: no Records section to point to.
    // A9 H5's one line over the text (bug-forge C2); the counts ride the text's title.
    expect(text(document.querySelector(".about") ?? undefined)).not.toContain(
      "Records",
    );
    expect(text(document.querySelector(".about") ?? undefined)).toContain(
      "Exactly what every stage of the planner's next round is given",
    );
    expect(
      document.querySelector("pre.rendered")?.getAttribute("title"),
    ).toContain("2 observations, 0 intents, none omitted");
  });
});

/* ── Fix round 2 ──────────────────────────────────────────────────────────── */

describe("fix round 2 on the Planner tab", () => {
  const settled = (number: number): PlanRoundView =>
    planRoundView({
      roundId: `rnd_${String(number)}`,
      number,
      stages: [stage({ stage: 1, kind: "main", definitionId: "main-agent" })],
    });

  test("a round's details show the messages queued for its main agent, and why one was not delivered (F1)", async () => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onGoalRounds = () =>
      ok({
        rounds: [
          {
            ...settled(2),
            status: "interrupted" as const,
            steers: [
              {
                messageId: "msg-1",
                directive: "Look at the refund path first.",
                urgency: "queued" as const,
                state: "not_delivered" as const,
                reason: "round_stopped" as const,
                queuedAt: AT,
                settledAt: AT + 1,
              },
              {
                messageId: "msg-2",
                directive: "And the coupon after that.",
                urgency: "queued" as const,
                state: "delivered" as const,
                reason: null,
                queuedAt: AT,
                settledAt: AT + 1,
              },
            ],
          },
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "planner");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    click(byText("Details"));
    await settle();
    const steers = [
      ...document.querySelectorAll('[aria-labelledby="round-messages"] li'),
    ].map((each) =>
      text(each).replace(text(each.querySelector(".when")), "AT"),
    );
    expect(steers).toEqual([
      "“Look at the refund path first.” AT Not delivered: the round was stopped before its main agent ran. It was not moved to a later round; ask the goal agent to send it again if it still matters.",
      "“And the coupon after that.” AT The main agent took it.",
    ]);
  });

  test("Plan next opens the new round, with focus on its heading, never the page (L-a)", async () => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    let planned = false;
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onGoalRounds = () =>
      ok({
        rounds: planned
          ? [
              {
                ...settled(2),
                roundId: "rnd_new",
                status: "running" as const,
                endedAt: null,
              },
              settled(1),
            ]
          : [settled(1)],
      });
    fake.onPlan = (_b, targetId, goalId) => {
      planned = true;
      return ok(
        planRoundStarted({ targetId, goalId, roundId: "rnd_new", stages: 1 }),
      );
    };
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "planner");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    const plan = byText("Plan next");
    plan.focus();
    click(plan);
    await settle();
    await settle();
    expect(focused().startsWith("<button")).toBe(true);
    expect(text(document.activeElement)).toContain("Round 2");
    expect(document.activeElement?.closest("h3")).not.toBeNull();
    expect(app.openRoundId).toBe("rnd_new");
  });
});
