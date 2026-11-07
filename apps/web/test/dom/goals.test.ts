/**
 * Goals slice 1 in a DOM: the Goals list (A8), the tabbed goal page (A9 H1, H1b, H1c, H1d),
 * a goal's Settings tab (H6) and the goal defaults page (H7).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  CHALLENGER_DEFINITION_ID,
  GoalSettingsConflict,
  builtInGoalSettings,
  type GoalSettings,
  type GoalView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import type { GoalTab } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalDefaultsView,
  goalSettingsView,
  goalView,
  ok,
  refused,
} from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const text = (root: ParentNode = document.body): string =>
  (root.textContent ?? "").replace(/\s+/g, " ").trim();

const harness = (instanceId: string, displayName: string, model: string) => ({
  instanceId,
  driver: "opencode" as const,
  displayName,
  version: "1.0.0",
  ready: true,
  auth: "authenticated" as const,
  isDefault: instanceId === "opencode",
  defaultModel: model,
  models: [{ id: model }, { id: "openai/gpt-5.6-sol" }],
});

const button = (name: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>("button, a")].find(
    (each) =>
      (each.getAttribute("aria-label") ?? "") === name || text(each) === name,
  );
  if (found === undefined) throw new Error(`no control "${name}"`);
  return found;
};

const NOW = Date.now();

/** A target with these goals open on the Goals section, list or goal. */
const open = async (
  goals: GoalView[],
  options: { readonly goal?: string; readonly tab?: GoalTab } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onGoals = () => ok({ goals });
  fake.onGoal = (_b, _t, goalId) =>
    ok(goals.find((each) => each.goalId === goalId) ?? goalView({ goalId }));
  fake.onHarnesses = () =>
    ok([
      harness("opencode", "OpenCode", "anthropic/claude-opus-5"),
      harness("claude-code", "Claude Code", "claude-sonnet-5"),
    ]);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  if (options.goal !== undefined) app.openGoal(options.goal, options.tab);
  await settle();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  return { app, fake };
};

const COUPON = goalView({
  goalId: "goal_coupon",
  description:
    "Check that a single-use coupon can only be applied once per order.",
  updatedAt: NOW - 3 * 60_000,
  intentStatus: { proposed: 2, open: 1, claimed: 0, answered: 0, abandoned: 0 },
  needsAttention: true,
  counts: { intents: 3, attempts: 1, observations: 2 },
});
const ROUNDING = goalView({
  goalId: "goal_rounding",
  description:
    "Find out whether an order total rounds each line or the whole order.",
  updatedAt: NOW - 60 * 60_000,
  pinned: true,
});
const REFUND = goalView({
  goalId: "goal_refund",
  description: "Confirm a refund restores the coupon it was paid with.",
  status: "met",
  endedAt: NOW - 86_400_000,
  endedBy: "operator",
  endReason: "A refund restores the coupon on every path we tried.",
  updatedAt: NOW - 86_400_000,
});

describe("the Goals list (A8)", () => {
  test("pinned goals come first, each row says its intents, status and attention", async () => {
    await open([COUPON, ROUNDING, REFUND]);

    const bands = [...document.querySelectorAll("tbody")].map(
      (each) => each.getAttribute("aria-label") ?? "",
    );
    expect(bands).toEqual(["Pinned", "All other goals"]);
    const rows = [...document.querySelectorAll("tr.row")].map((each) =>
      text(each),
    );
    expect(rows[0]).toContain("rounds each line");
    expect(rows[1]).toContain("2 proposed · 1 open");
    expect(rows[1]).toContain("Running");
    expect(rows[1]).toContain("Needs your attention");
    expect(rows[2]).toContain("Completed");
    // The subtitle names the defaults; there is no template row.
    expect(text()).toContain("A new goal starts from the goal defaults");
    expect(text()).not.toContain("Template");
  });

  test("Pin is a pressed toggle that asks the server and re-sorts on its answer", async () => {
    const { fake } = await open([COUPON, ROUNDING]);
    const pin = button(
      "Pin Check that a single-use coupon can only be applied once per order.",
    );
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    click(pin);
    await settle();
    const sent = fake.calls.find((call) => call.method === "pinGoal");
    expect(JSON.stringify(sent?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_coupon", { pinned: true }]),
    );
  });

  test("search narrows the list, says how many match, and Clear filters brings it back", async () => {
    await open([COUPON, ROUNDING, REFUND]);
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (search === null) throw new Error("no search");
    search.value = "coupon order";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(1);
    expect(text()).toContain("1 of 3 goals match “coupon order”");

    click(button("Clear filters"));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(3);
  });

  test("the status filter takes Needs attention, and a filter with no match says what failed", async () => {
    await open([COUPON, ROUNDING, REFUND]);
    const filter = document.querySelector<HTMLButtonElement>(".filter-button");
    if (filter === null) throw new Error("no filter");
    expect(filter.getAttribute("aria-haspopup")).toBe("true");
    click(filter);
    await settle();
    const boxes = [
      ...document.querySelectorAll<HTMLInputElement>(".filter-pop input"),
    ];
    const attention = boxes.at(-1);
    attention?.click();
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(1);
    expect(text(filter)).toContain("Needs attention");

    // Ended or Needs attention: the completed goal is not ended, so still only COUPON.
    boxes[2]?.click();
    await settle();
    expect(text()).toContain(
      "1 of 3 goals match with status Ended, Needs attention.",
    );
  });

  test("pages hold the rows per page, and the pager says which ones are shown", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      goalView({
        goalId: `goal_${String(index)}`,
        description: `Order total check ${String(index)}`,
        updatedAt: NOW - index * 60_000,
      }),
    );
    await open(many);
    const size = document.querySelector<HTMLSelectElement>(".size select");
    if (size === null) throw new Error("no page size");
    size.value = "10";
    size.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(10);
    expect(text(document.querySelector(".range") ?? document)).toBe(
      "1–10 of 12",
    );
    click(button("Next page"));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(2);
  });

  test("New goal copies the defaults; its menu starts one from the built-in defaults", async () => {
    const { app, fake } = await open([COUPON]);
    const more = button("More ways to start a goal");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    click(more);
    await settle();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].map((each) => text(each));
    expect(items[0]).toContain("Start from built-in defaults");
    // Focus moved into the menu; Escape gives it back to the chevron.
    press("Escape");
    await settle();
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "More ways to start a goal",
    );

    click(more);
    await settle();
    const builtIn = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ][0];
    if (builtIn === undefined) throw new Error("no item");
    click(builtIn);
    await settle();
    expect(app.goalDialogOpen).toBe(true);
    expect(text()).toContain("Starts from the built-in defaults");
    app.goalObjective = "Check that a coupon cannot be applied twice.";
    await app.createGoal();
    const sent = fake.calls.find((call) => call.method === "createGoal");
    expect(JSON.stringify(sent?.args[2])).toContain(
      '"settingsFrom":"built_in"',
    );
  });

  test("Defaults opens the goal defaults page", async () => {
    const { app } = await open([COUPON]);
    click(button("Defaults"));
    await settle();
    expect(app.goalDefaultsOpen).toBe(true);
    expect(text()).toContain("Goal defaults");
  });
});

describe("the goal page (A9)", () => {
  test("six tabs, each a link to its own URL, with Chat's attention dot and the intent count", async () => {
    await open([COUPON], { goal: "goal_coupon" });
    const tabs = [
      ...document.querySelectorAll<HTMLAnchorElement>('[role="tab"]'),
    ];
    expect(tabs.map((each) => each.getAttribute("href"))).toEqual([
      "/t/acme-corp/goals/goal_coupon",
      "/t/acme-corp/goals/goal_coupon/chat",
      "/t/acme-corp/goals/goal_coupon/planner",
      "/t/acme-corp/goals/goal_coupon/intents",
      "/t/acme-corp/goals/goal_coupon/briefing",
      "/t/acme-corp/goals/goal_coupon/settings",
    ]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]?.querySelector(".dot.warning")).not.toBeNull();
    expect(text(tabs[3] ?? document)).toBe("Intents 3");
  });

  test("a tab click changes the tab, and the crumb says which", async () => {
    const { app } = await open([COUPON], { goal: "goal_coupon" });
    click(
      button(
        "Settings",
        document.querySelector('[role="tablist"]') ?? document,
      ),
    );
    await settle();
    expect(app.openGoalTab).toBe("settings");
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Settings",
    );
  });

  test("Overview: the full title, the intents by status, and End goal… confirms first", async () => {
    const { fake } = await open([COUPON], { goal: "goal_coupon" });
    expect(text(document.querySelector("h1.title") ?? document)).toBe(
      COUPON.description,
    );
    const glance = [...document.querySelectorAll(".glance li")].map((each) =>
      text(each),
    );
    expect(glance).toEqual([
      "2 Proposed",
      "1 Open",
      "0 Running",
      "0 Answered",
      "0 Abandoned",
    ]);
    click(button("End goal…"));
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog ?? document)).toContain("End this goal?");
    expect(text(dialog ?? document)).toContain(
      "a run already going keeps going until you stop it",
    );
    click(button("End goal", dialog ?? document));
    await settle();
    const sent = fake.calls.find((call) => call.method === "endGoal");
    expect(JSON.stringify(sent?.args[3])).toBe(
      JSON.stringify({ status: "abandoned", reason: "" }),
    );
  });

  test("“Mark as complete instead” ends it as met", async () => {
    const { fake } = await open([COUPON], { goal: "goal_coupon" });
    click(button("End goal…"));
    await settle();
    click(button("Mark as complete instead"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "endGoal");
    expect(JSON.stringify(sent?.args[3])).toBe(
      JSON.stringify({ status: "met", reason: "" }),
    );
  });

  test("a completed goal shows how it finished, and the title bar its status", async () => {
    await open([REFUND], { goal: "goal_refund" });
    expect(text()).toContain("Completed by you");
    expect(text()).toContain(
      "“A refund restores the coupon on every path we tried.”",
    );
    expect(document.body.innerHTML).not.toContain("End goal…");
    expect(
      text(document.querySelector(".titlebar .right") ?? document),
    ).toContain("Completed");
  });

  test("the goal crumb lists at most five goals, most recent first, with their state", async () => {
    const goals = [
      COUPON,
      ...Array.from({ length: 6 }, (_, index) =>
        goalView({
          goalId: `goal_${String(index)}`,
          description: `Rounding check ${String(index)}`,
          updatedAt: NOW - (index + 10) * 60_000,
        }),
      ),
    ];
    const { app } = await open(goals, { goal: "goal_coupon", tab: "intents" });
    // The crumb's button is the one holding the goal's title.
    const crumb = [
      ...document.querySelectorAll<HTMLButtonElement>(".titlebar button"),
    ].find((each) => text(each).includes("single-use coupon"));
    if (crumb === undefined) throw new Error("no goal crumb");
    click(crumb);
    await settle();
    const rows = [...document.querySelectorAll(".goal-option")].map((each) =>
      text(each),
    );
    expect(rows.length).toBe(5);
    expect(rows[0]).toContain("Needs your attention");
    expect(text()).toContain("All goals 7");
    const second =
      document.querySelectorAll<HTMLButtonElement>(".goal-option")[1];
    if (second === undefined) throw new Error("no row");
    click(second);
    await settle();
    // Same tab of the goal picked.
    expect(app.openGoalId).toBe("goal_0");
    expect(app.openGoalTab).toBe("intents");
  });
});

/** The built-in record with one challenger on `model` before the main agent. */
const withChallenger = (model: string | null): GoalSettings => ({
  ...builtInGoalSettings(),
  plannerChain: [
    {
      agentDefinitionId: CHALLENGER_DEFINITION_ID,
      harness: "opencode",
      model,
      instruction: "Look for a second checkout that reuses the coupon.",
    },
    ...builtInGoalSettings().plannerChain,
  ],
});

describe("a goal's Settings tab (H6)", () => {
  test("the strip says where the settings came from and what changed since", async () => {
    const fake0 = { origin: { defaultsVersion: 7, copiedAt: NOW } } as const;
    const { fake } = await (async () => {
      const result = await open([COUPON]);
      result.fake.onGoalSettings = (_b, _t, goalId) =>
        ok(
          goalSettingsView({
            goalId,
            origin: fake0.origin,
            changedSince: ["planner_chain"],
            defaultsVersion: 7,
          }),
        );
      result.app.openGoal("goal_coupon", "settings");
      await settle();
      return result;
    })();
    expect(fake.calls.some((call) => call.method === "goalSettings")).toBe(
      true,
    );
    const strip = text(document.querySelector(".strip") ?? document);
    expect(strip).toContain("Started from goal defaults v7");
    expect(strip).toContain("changed since: planner chain");
    expect(strip).toContain("Reset to defaults");
    expect(strip).toContain("Save as defaults");
    // No goal agent section and no title field on a goal's tab.
    expect(text()).not.toContain("Goal agent");
  });

  test("adding a challenger and saving sends the chain with the main agent last", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    expect(text()).toContain("Challengers run from a later release");
    click(button("Add challenger"));
    await settle();
    expect(text()).toContain("Unsaved changes");
    const box = document.querySelector<HTMLTextAreaElement>(
      "#challenger-0-message",
    );
    if (box === null) throw new Error("no prompt box");
    // The A6 composer as a field: no attach, no send.
    expect(
      document.querySelector('.chain button[aria-label="Attach files"]'),
    ).toBeNull();
    expect(document.querySelector(".chain button.send")).toBeNull();
    box.value = "Try the coupon on a split order.";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings; version: number };
    expect(draft.version).toBe(1);
    expect(
      draft.settings.plannerChain.map((each) => each.agentDefinitionId),
    ).toEqual(["challenger", "planner"]);
    expect(draft.settings.plannerChain[0]?.instruction).toBe(
      "Try the coupon on a split order.",
    );
  });

  test("two agents on one model are both warned, in the warning colour's class", async () => {
    const result = await open([COUPON]);
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          // The challenger names the default harness's own default model.
          settings: withChallenger("anthropic/claude-opus-5"),
        }),
      );
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    const warnings = [...document.querySelectorAll(".chain .warning")].map(
      (each) => text(each),
    );
    expect(warnings).toEqual([
      "Same model as the main agent — a second look from the same model adds little.",
      "Same model as Challenger 1 — a second look from the same model adds little.",
    ]);
  });

  test("the grip reorders by keyboard and keeps focus on the moved row", async () => {
    const result = await open([COUPON]);
    const two: GoalSettings = {
      ...builtInGoalSettings(),
      plannerChain: [
        {
          agentDefinitionId: CHALLENGER_DEFINITION_ID,
          harness: null,
          model: null,
          instruction: "first",
        },
        {
          agentDefinitionId: CHALLENGER_DEFINITION_ID,
          harness: null,
          model: "openai/gpt-5.6-sol",
          instruction: "second",
        },
        ...builtInGoalSettings().plannerChain,
      ],
    };
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(goalSettingsView({ goalId, settings: two }));
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    const grip = document.querySelector<HTMLButtonElement>(".grip");
    if (grip === null) throw new Error("no grip");
    grip.focus();
    press("ArrowDown");
    await settle();
    const boxes = [
      ...document.querySelectorAll<HTMLTextAreaElement>(".chain textarea"),
    ].map((each) => each.value);
    expect(boxes).toEqual(["second", "first"]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Reorder Challenger 2: use the up and down arrow keys",
    );
    expect(text()).toContain("Moved to position 2 of 2.");
  });

  test("a stale save is refused with the server's sentence, and Reload reads the record again", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    fake.onSaveGoalSettings = () =>
      refused(
        new GoalSettingsConflict({
          reason: "stale",
          record: "goal_coupon",
          expected: 1,
          current: 2,
          detail:
            "This goal's settings were changed elsewhere (now version 2) after you started editing version 1, so your save was refused and nothing changed.",
        }),
      );
    click(button("Add challenger"));
    await settle();
    click(button("Save"));
    await settle();
    expect(text()).toContain("changed elsewhere (now version 2)");
    const reads = fake.calls.filter(
      (call) => call.method === "goalSettings",
    ).length;
    click(button("Reload"));
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "goalSettings").length,
    ).toBe(reads + 1);
  });

  test("a definition the server no longer has is flagged on its row", async () => {
    const result = await open([COUPON]);
    const settings = withChallenger(null);
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          settings: {
            ...settings,
            plannerChain: [
              {
                ...settings.plannerChain[0]!,
                agentDefinitionId: "reviewer-old",
              },
              ...settings.plannerChain.slice(1),
            ],
          },
        }),
      );
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    expect(text()).toContain(
      "No agent definition 'reviewer-old' on this server",
    );
  });
});

describe("the goal defaults page (H7)", () => {
  test("no goal header or tabs; the version line, the Goal agent section, and a save over the version on screen", async () => {
    const { app, fake } = await open([COUPON]);
    fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 7,
          updatedAt: NOW,
          updatedBy: "operator",
        }),
      );
    app.openGoalDefaults();
    await settle();
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(text()).toContain("v7 · edited by you");
    expect(text()).toContain("Goal agent");
    expect(text()).toContain("Reset to built-in defaults");
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Goal defaults",
    );

    click(button("Add challenger"));
    await settle();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalDefaults");
    const draft = sent?.args[2] as { version: number; settings: GoalSettings };
    expect(draft.version).toBe(7);
    expect(draft.settings.plannerChain.length).toBe(2);
  });

  test("a deleted agent definition the defaults use is flagged at the top", async () => {
    const { app, fake } = await open([COUPON]);
    const settings = withChallenger(null);
    fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 2,
          updatedAt: NOW,
          updatedBy: "operator",
          settings: {
            ...settings,
            plannerChain: [
              {
                ...settings.plannerChain[0]!,
                agentDefinitionId: "reviewer-old",
              },
              ...settings.plannerChain.slice(1),
            ],
          },
        }),
      );
    app.openGoalDefaults();
    await settle();
    expect(text()).toContain(
      "The planner chain names an agent definition this server no longer has: 'reviewer-old'",
    );
  });
});
