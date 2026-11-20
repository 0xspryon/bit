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
  PromptInvalid,
  type GoalView,
  type IntentView,
  type PlanRoundView,
  type PromptsIndexView,
  type RoundStageView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  agentDefinitionDetailView,
  goalBriefingView,
  goalView,
  intentView,
  ok,
  planRoundStarted,
  planRoundView,
  promptsIndexView,
  refused,
  runningRound,
} from "../fakeServer";
import {
  click,
  focused,
  mountInto,
  press,
  pressEnterIn,
  settle,
  type Mounted,
} from "./dom";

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
  requested: { harness: "opencode", model: "gpt-6.1-terra", thinking: null },
  ran: {
    instanceId: "opencode",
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
    expect(focused().startsWith("<h3")).toBe(true);
    expect(text(document.activeElement)).toContain("Round 2");
  });

  test("the stepper is a tablist: arrows, Home and End move the stage and focus together (L7)", async () => {
    await openPlanner(goalView({ goalId: "goal_1", status: "running" }));
    const stepper = document.querySelector(
      '[aria-label="The round\'s stages"]',
    );
    expect(stepper?.getAttribute("role")).toBe("tablist");
    // The running stage is the one shown, and the only tab stop.
    const stops = () =>
      [...(stepper?.querySelectorAll('[role="tab"]') ?? [])]
        .map((each) => `${each.id}:${String(each.getAttribute("tabindex"))}`)
        .join(",");
    expect(stops()).toBe("stage-step-1:-1,stage-step-2:0,stage-step-3:-1");
    document.getElementById("stage-step-2")?.focus();
    press("ArrowRight");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-3");
    expect(
      document.getElementById("stage-step-3")?.getAttribute("aria-selected"),
    ).toBe("true");
    press("Home");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-1");
    press("ArrowLeft");
    await settle();
    expect(document.activeElement?.id).toBe("stage-step-3");
    press("End");
    await settle();
    expect(stops()).toBe("stage-step-1:-1,stage-step-2:-1,stage-step-3:0");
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
    click(document.getElementById("stage-step-3") ?? document.body);
    await settle();
    expect(text(document.querySelector(".marker"))).toBe(
      "Main agent · fresh session · input: the briefing + Challengers 1–2's drafts (2) and suggestions (1)",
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

  test("Approve from the row's menu moves it and keeps focus on that row's menu (slice 5a)", async () => {
    const question = "Does a second cart reuse SAVE10?";
    const { fake } = await openIntents(
      intentView({ intentId: "int_1", question, status: "proposed" }),
    );
    await pick("Approve");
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

describe("Target settings › Agents after fix 1 (M1, L8, L9, decision 5)", () => {
  const custom = (
    id: string,
    archived: boolean,
    version = 2,
  ): PromptsIndexView["definitions"][number] => ({
    id,
    role: "challenger",
    description: `${id}'s purpose.`,
    state: "edited",
    usedBy: "Not used",
    editedAt: AT,
    editedBy: "operator",
    version,
    parts: [],
    custom: true,
    archived,
  });

  /** Agents with customs whose archived flags the fake keeps, so the list moves. */
  const openAgents = async (
    customs: { id: string; archived: boolean }[],
  ): Promise<{ app: App; fake: FakeServer }> => {
    const fake = new FakeServer();
    const state = new Map(customs.map((each) => [each.id, each.archived]));
    fake.onGoals = () => ok({ goals: [] });
    const base = promptsIndexView();
    fake.onPrompts = (_b, targetId) =>
      ok(
        promptsIndexView({
          targetId,
          definitions: [
            ...base.definitions,
            ...[...state].map(([id, archived]) => custom(id, archived)),
          ],
        }),
      );
    const archive = fake.onArchiveAgentDefinition;
    fake.onArchiveAgentDefinition = (...args) => {
      state.set(args[2], args[3].archived);
      return archive(...args);
    };
    fake.onAgentDefinition = (_b, targetId, id) =>
      ok(
        agentDefinitionDetailView("challenger", {
          targetId,
          id,
          description: `${id}'s purpose.`,
          state: "edited",
          version: 2,
          custom: true,
          archived: state.get(id) ?? false,
        }),
      );
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openTargetSettings("agents");
    await settle();
    mounted.push(mountInto(TitleBar, { app }));
    mounted.push(mountInto(Target, { app }));
    await settle();
    return { app, fake };
  };

  const confirmArchive = async (): Promise<void> => {
    const dialog = document.querySelector('[role="dialog"]');
    if (dialog === null) throw new Error("no dialog");
    click(byText("Archive", dialog));
    await settle();
    await settle();
  };

  test("row buttons carry the row in their names (L8)", async () => {
    await openAgents([
      { id: "challenger-boundary", archived: false },
      { id: "challenger-race-v1", archived: true },
    ]);
    expect(byLabel("Archive challenger-boundary").textContent?.trim()).toBe(
      "Archive",
    );
    // Six: the worker is hidden until slice 5b (goal port P2).
    click(byText("All 6"));
    await settle();
    expect(byLabel("Restore challenger-race-v1").textContent?.trim()).toBe(
      "Restore",
    );
  });

  test("Archive confirm puts focus on the row that took the archived one's place (M1)", async () => {
    await openAgents([
      { id: "challenger-boundary", archived: false },
      { id: "challenger-timing", archived: false },
    ]);
    click(byLabel("Archive challenger-boundary"));
    await settle();
    await confirmArchive();
    expect(
      document.querySelector('li[data-definition="challenger-boundary"]'),
    ).toBe(null);
    expect(focusedName()).toBe("challenger-timing");
  });

  test("Archive of the last row puts focus on the row before it (M1)", async () => {
    await openAgents([{ id: "challenger-boundary", archived: false }]);
    click(byLabel("Archive challenger-boundary"));
    await settle();
    await confirmArchive();
    // The challenger: the worker is hidden until slice 5b (goal port P2).
    expect(focusedName()).toBe("challenger");
  });

  test("Restore that empties the Archived list puts focus on the filter (M1)", async () => {
    await openAgents([{ id: "challenger-race-v1", archived: true }]);
    click(byText("Archived 1"));
    await settle();
    click(byLabel("Restore challenger-race-v1"));
    await settle();
    await settle();
    expect(document.querySelectorAll("li[data-definition]").length).toBe(0);
    expect(focusedName()).toBe("Archived 0");
  });

  test("Restore under All keeps the row and puts focus on its new Archive (M1)", async () => {
    await openAgents([{ id: "challenger-race-v1", archived: true }]);
    click(byText("All 5"));
    await settle();
    click(byLabel("Restore challenger-race-v1"));
    await settle();
    await settle();
    expect(focusedName()).toBe("Archive challenger-race-v1");
  });

  const fillNew = async (slug: string): Promise<void> => {
    click(byText("New agent definition"));
    await settle();
    const field = document.getElementById("new-definition-slug");
    const description = document.getElementById("new-definition-description");
    if (
      !(field instanceof HTMLInputElement) ||
      !(description instanceof HTMLInputElement)
    )
      throw new Error("no fields");
    field.value = slug;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    description.value = "Look for steps that can be raced.";
    description.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  };

  test("Create opens the new editor with focus on its heading (M1)", async () => {
    const { app } = await openAgents([]);
    await fillNew("timing");
    click(byText("Create"));
    await settle();
    await settle();
    await settle();
    expect(app.targetSettingsItem).toBe("challenger-timing");
    expect(focused().startsWith("<h1")).toBe(true);
    expect(text(document.activeElement)).toBe("challenger-timing");
  });

  test("a slug the server refuses puts focus on the slug field (L9)", async () => {
    const { fake } = await openAgents([]);
    fake.onCreateAgentDefinition = () =>
      refused(
        new PromptInvalid({
          record: "challenger-timing",
          problems: [
            {
              kind: "description",
              name: "slug",
              message:
                "challenger-timing already exists on this target. Choose another name.",
            },
          ],
          detail:
            "challenger-timing already exists on this target. Choose another name.",
        }),
      );
    await fillNew("timing");
    click(byText("Create"));
    await settle();
    await settle();
    expect(document.activeElement?.id).toBe("new-definition-slug");
    expect(text(document.querySelector('[role="alert"]'))).toContain(
      "already exists on this target",
    );
  });

  test("the editor's ··· menu archives and restores, keeping focus on the menu (decision 5)", async () => {
    const { app, fake } = await openAgents([
      { id: "challenger-boundary", archived: false },
    ]);
    app.openTargetSettings("agents", "challenger-boundary");
    await settle();
    await settle();
    const more = byLabel("More actions for challenger-boundary");
    more.focus();
    click(more);
    await settle();
    click(byText("Archive Hidden from pickers; keeps running where used"));
    await settle();
    await settle();
    await confirmArchive();
    const calls = fake.calls
      .filter((each) => each.method === "archiveAgentDefinition")
      .map((each) => JSON.stringify(each.args.slice(2)));
    expect(calls).toEqual([
      JSON.stringify(["challenger-boundary", { version: 2, archived: true }]),
    ]);
    expect(text(document.querySelector(".title-row"))).toContain("Archived");
    expect(focusedName()).toBe("More actions for challenger-boundary");

    click(byLabel("More actions for challenger-boundary"));
    await settle();
    click(byText("Restore Back in pickers and new chains"));
    await settle();
    await settle();
    expect(
      fake.calls
        .filter((each) => each.method === "archiveAgentDefinition")
        .map((each) => JSON.stringify(each.args.slice(2)))
        .at(-1),
    ).toBe(
      JSON.stringify(["challenger-boundary", { version: 3, archived: false }]),
    );
    expect(text(document.querySelector(".title-row"))).toContain("Custom");
    expect(focusedName()).toBe("More actions for challenger-boundary");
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

/* ── Fix round 2 ──────────────────────────────────────────────────────────── */

describe("fix round 2 on the Planner tab", () => {
  const settled = (number: number): PlanRoundView =>
    planRoundView({
      roundId: `rnd_${String(number)}`,
      number,
      stages: [stage({ stage: 1, kind: "main", definitionId: "main-agent" })],
    });

  test("a round shows the steers queued for its main agent, and why one was not delivered (F1)", async () => {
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
    const steers = [
      ...document.querySelectorAll(
        '[aria-label="Steers queued for the main agent"] li',
      ),
    ].map((each) => text(each));
    expect(steers).toEqual([
      "Steer not delivered “Look at the refund path first.” Not delivered: the round was stopped before its main agent ran. It was not moved to a later round; ask the goal agent to send it again if it still matters.",
      "Steer delivered “And the coupon after that.” The main agent took it.",
    ]);
  });

  test("Plan next puts focus on the new round's entry, never the page (L-a)", async () => {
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
    expect(document.activeElement?.getAttribute("aria-current")).toBe("true");
  });
});

describe("New agent definition submits on Enter (L-b)", () => {
  const openNew = async (): Promise<FakeServer> => {
    const fake = new FakeServer();
    fake.onGoals = () => ok({ goals: [] });
    fake.onPrompts = (_b, targetId) => ok(promptsIndexView({ targetId }));
    fake.onAgentDefinition = (_b, targetId, id) =>
      ok(
        agentDefinitionDetailView("challenger", {
          targetId,
          id,
          state: "edited",
          version: 1,
          custom: true,
        }),
      );
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openTargetSettings("agents");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    click(byText("New agent definition"));
    await settle();
    return fake;
  };
  const field = (id: string): HTMLInputElement => {
    const found = document.getElementById(id);
    if (!(found instanceof HTMLInputElement)) throw new Error(`no ${id}`);
    return found;
  };

  test("Enter with no name puts focus on the name, which says what it needs", async () => {
    const fake = await openNew();
    pressEnterIn(field("new-definition-description"));
    await settle();
    expect(document.activeElement?.id).toBe("new-definition-slug");
    expect(text(document.getElementById("slug-hint"))).toBe(
      "Choose a name: lowercase letters, numbers and hyphens.",
    );
    expect(
      fake.calls.some((each) => each.method === "createAgentDefinition"),
    ).toBe(false);
  });

  test("Enter in a filled form creates the definition", async () => {
    const fake = await openNew();
    const slug = field("new-definition-slug");
    slug.value = "timing";
    slug.dispatchEvent(new Event("input", { bubbles: true }));
    const description = field("new-definition-description");
    description.value = "Look for steps that can be raced.";
    description.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    pressEnterIn(description);
    await settle();
    await settle();
    expect(
      fake.calls.some((each) => each.method === "createAgentDefinition"),
    ).toBe(true);
  });
});
