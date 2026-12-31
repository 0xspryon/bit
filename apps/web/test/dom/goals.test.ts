/**
 * Goal-loop slice 2 in a DOM: the Goals list (A8), the tabbed goal page (A9 H1, H1b, H1d),
 * a goal's Settings tab (H6) and Target settings › Goal defaults (A10 T1).
 *
 * Every assertion compares strings — text, attributes, call arguments — never a node.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  CHALLENGER_DEFINITION_ID,
  GoalNotFound,
  GoalRefused,
  GoalSettingsConflict,
  GoalSettingsInvalid,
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
  goalNeeds,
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
  driver: instanceId,
  displayName,
  version: "1.0.0",
  ready: true,
  auth: "authenticated" as const,
  isDefault: instanceId === "pi",
  defaultModel: model,
  models: [
    {
      id: model,
      optionDescriptors: [
        {
          id: "variant",
          label: "Thinking",
          type: "select" as const,
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "high", label: "High" },
            { id: "max", label: "Max" },
          ],
        },
      ],
    },
    { id: "openai/gpt-5.6-sol" },
  ],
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

/** Types a brief into a chain row, as the operator would. */
const fillBrief = async (row: number, words: string): Promise<void> => {
  const brief = document.querySelector<HTMLInputElement>(
    `input[aria-label="One-line brief for Challenger ${String(row)}"]`,
  );
  if (brief === null) throw new Error("no brief");
  brief.value = words;
  brief.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};

/** A row's Pin toggle: named "Pin", and described by the goal's title. */
const pinOf = (title: string): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Pin"]'),
  ].find(
    (each) =>
      document.getElementById(each.getAttribute("aria-describedby") ?? "")
        ?.textContent === title,
  );
  if (found === undefined) throw new Error(`no Pin for "${title}"`);
  return found;
};

/** An element's accessible name, as far as this form's controls need it computed. */
const accessibleName = (element: HTMLElement): string => {
  const labelledby = element.getAttribute("aria-labelledby");
  if (labelledby !== null) {
    return labelledby
      .split(/\s+/)
      .map((id) =>
        text(document.getElementById(id) ?? document.createElement("i")),
      )
      .join(" ")
      .trim();
  }
  const label = element.getAttribute("aria-label");
  if (label !== null) return label.trim();
  const wrapping = element.closest("label");
  const forId =
    element.id === ""
      ? null
      : document.querySelector(`label[for="${element.id}"]`);
  return text(forId ?? wrapping ?? document.createElement("i"));
};

/** A target with these goals open on the Goals section, list or goal. */
const open = async (
  goals: GoalView[],
  options: {
    readonly goal?: string;
    readonly tab?: GoalTab;
    /** Pi configured but down: not ready, its catalogue a placeholder. */
    readonly piDown?: boolean;
    /** Answers to set before the screen first reads them. */
    readonly before?: (fake: FakeServer) => void;
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onGoals = () => ok({ goals });
  fake.onGoal = (_b, _t, goalId) =>
    ok(goals.find((each) => each.goalId === goalId) ?? goalView({ goalId }));
  fake.onHarnesses = () =>
    ok([
      options.piDown === true
        ? {
            ...harness("pi", "Pi", "anthropic/claude-opus-5"),
            ready: false,
            catalogueKnown: false,
            models: [{ id: "anthropic/claude-opus-5" }],
          }
        : harness("pi", "Pi", "anthropic/claude-opus-5"),
      harness("claude-code", "Claude Code", "claude-sonnet-5"),
    ]);
  options.before?.(fake);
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
  title:
    "Check that a single-use coupon can only be applied once per order. Two checkouts at the same moment should not both get the discount.",
  updatedAt: NOW - 3 * 60_000,
  intentStatus: {
    proposed: 2,
    open: 1,
    claimed: 0,
    completedPositive: 0,
    completedInconclusive: 0,
    completedNegative: 0,
    closedByPlanner: 0,
    rejected: 0,
  },
  attention: goalNeeds({ approval: 2 }, 2),
  counts: { intents: 3, attempts: 1, observations: 2 },
});
const ROUNDING = goalView({
  goalId: "goal_rounding",
  title: "Find out whether an order total rounds each line or the whole order.",
  updatedAt: NOW - 60 * 60_000,
  pinned: true,
});
const PAUSED = goalView({
  goalId: "goal_paused",
  title: "Compare the public GraphQL schema with the documented API.",
  status: "paused",
  updatedAt: NOW - 2 * 60 * 60_000,
});
/** Just created: every goal starts paused, and this one has never run (bug-forge 5). */
const FRESH = goalView({
  goalId: "goal_fresh",
  title: "Map which admin routes answer without a session.",
  status: "paused",
  startedAt: null,
  updatedAt: NOW - 60_000,
});
const REFUND = goalView({
  goalId: "goal_refund",
  title: "Confirm a refund restores the coupon it was paid with.",
  status: "completed_met",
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
    expect(rows[1]).toContain("Needs you · 2");
    expect(rows[2]).toContain("Completed · Met");
    // A goal with no intents says so; only non-zero statuses are counted.
    expect(rows[0]).toContain("No intents yet");
    expect(rows[1]).not.toContain("0 claimed");
    // The subtitle names the defaults; there is no template row.
    expect(text()).toContain(
      "New goals start from this target's goal defaults",
    );
    expect(text()).not.toContain("Template");
  });

  test("the row actions are fixed: View · Pause/Resume · Pin · Archive · Delete, the last two disabled", async () => {
    await open([COUPON, PAUSED, REFUND]);
    const actionsOf = (index: number) => {
      const row = document.querySelectorAll("tr.row").item(index);
      return [...row.querySelectorAll<HTMLElement>(".row-actions > *")].map(
        (each) =>
          `${(each.getAttribute("aria-label") ?? "").split(" ")[0] ?? ""}${each.hasAttribute("disabled") || each.getAttribute("aria-disabled") === "true" ? "(disabled)" : ""}`,
      );
    };
    expect(actionsOf(0)).toEqual([
      "View",
      "Pause",
      "Pin",
      "Archive(disabled)",
      "Delete(disabled)",
    ]);
    expect(actionsOf(1)).toEqual([
      "View",
      "Resume",
      "Pin",
      "Archive(disabled)",
      "Delete(disabled)",
    ]);
    // A completed goal's slot is disabled.
    expect(actionsOf(2)[1]).toBe("Pause(disabled)");
  });

  test("Pause and Resume ask the server and the row takes its answer", async () => {
    const { fake } = await open([COUPON, PAUSED]);
    click(button(`Pause ${COUPON.title}`));
    await settle();
    const paused = fake.calls.find((call) => call.method === "pauseGoal");
    expect(JSON.stringify(paused?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_coupon", { paused: true }]),
    );
    click(button(`Resume ${PAUSED.title}`));
    await settle();
    const resumed = fake.calls.filter((call) => call.method === "pauseGoal")[1];
    expect(JSON.stringify(resumed?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_paused", { paused: false }]),
    );
    expect(text(document.querySelectorAll("tr.row")[0] ?? document)).toContain(
      "Paused",
    );
  });

  test("a goal that has never run offers Start where Resume would be, and Start asks the server to resume it (bug-forge 5)", async () => {
    const { fake } = await open([FRESH, PAUSED]);
    const slotOf = (goal: GoalView) =>
      [
        ...document.querySelectorAll<HTMLElement>(
          '.row-actions [data-goal-action="pause"]',
        ),
      ]
        .find((each) => each.dataset["goalId"] === goal.goalId)
        ?.getAttribute("aria-label");
    expect(slotOf(FRESH)).toBe(`Start ${FRESH.title}`);
    expect(slotOf(PAUSED)).toBe(`Resume ${PAUSED.title}`);
    // Its status is Paused all the same.
    expect(text(document.querySelectorAll("tr.row")[0] ?? document)).toContain(
      "Paused",
    );
    click(button(`Start ${FRESH.title}`));
    await settle();
    const sent = fake.calls.find((call) => call.method === "pauseGoal");
    expect(JSON.stringify(sent?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_fresh", { paused: false }]),
    );
  });

  test("Pin is a pressed toggle that asks the server and re-sorts on its answer", async () => {
    const { fake } = await open([COUPON, ROUNDING]);
    const pin = pinOf(COUPON.title);
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    click(pin);
    await settle();
    const sent = fake.calls.find((call) => call.method === "pinGoal");
    expect(JSON.stringify(sent?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_coupon", { pinned: true }]),
    );
    // Pressed while pinned, and the name stays "Pin": the state is said once, by
    // aria-pressed, never also by the label.
    const pinned = pinOf(ROUNDING.title);
    expect(pinned.getAttribute("aria-pressed")).toBe("true");
    expect(pinned.getAttribute("aria-label")).toBe("Pin");
  });

  test("Archive and Delete are focusable, aria-disabled, described as not available yet, and do nothing", async () => {
    await open([COUPON]);
    for (const verb of ["Archive", "Delete"]) {
      const control = button(`${verb} ${COUPON.title}`);
      expect(control.hasAttribute("disabled")).toBe(false);
      expect(control.getAttribute("aria-disabled")).toBe("true");
      expect(
        text(
          document.getElementById(
            control.getAttribute("aria-describedby") ?? "",
          ) ?? document.createElement("i"),
        ),
      ).toBe("Not available yet");
      control.focus();
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        `${verb} ${COUPON.title}`,
      );
    }
  });

  test("within each band, goals in progress come before finished ones, each most recently updated first", async () => {
    const finishedNewest = goalView({
      goalId: "goal_done_new",
      title: "Finished, but updated a moment ago.",
      status: "ended",
      updatedAt: NOW - 1_000,
    });
    const pinnedDone = goalView({
      goalId: "goal_pinned_done",
      title: "Pinned and finished.",
      status: "completed_met",
      pinned: true,
      updatedAt: NOW - 500,
    });
    const notMet = goalView({
      goalId: "goal_not_met",
      title: "Finished as not met.",
      status: "completed_not_met",
      updatedAt: NOW - 30 * 60_000,
    });
    await open([
      REFUND,
      finishedNewest,
      COUPON,
      pinnedDone,
      ROUNDING,
      PAUSED,
      notMet,
    ]);
    const order = [...document.querySelectorAll("tr.row .title")].map(
      (each) => each.getAttribute("id")?.replace("goal-title-", "") ?? "",
    );
    expect(order).toEqual([
      // Pinned: in progress, then finished.
      "goal_rounding",
      "goal_pinned_done",
      // Everything else: running and paused by update, then the finished by update.
      "goal_coupon",
      "goal_paused",
      "goal_done_new",
      "goal_not_met",
      "goal_refund",
    ]);
    // The finished rows are dimmed.
    expect(
      [...document.querySelectorAll("tr.row.ended .title")].map(
        (each) => each.getAttribute("id") ?? "",
      ),
    ).toEqual([
      "goal-title-goal_pinned_done",
      "goal-title-goal_done_new",
      "goal-title-goal_not_met",
      "goal-title-goal_refund",
    ]);
  });

  test("the status filter closes on Esc from its toggle, and when focus tabs out of it", async () => {
    await open([COUPON, REFUND]);
    const filter = document.querySelector<HTMLButtonElement>(".filter-button");
    if (filter === null) throw new Error("no filter");
    click(filter);
    await settle();
    expect(filter.getAttribute("aria-expanded")).toBe("true");
    filter.focus();
    filter.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await settle();
    expect(filter.getAttribute("aria-expanded")).toBe("false");

    click(filter);
    await settle();
    const lastBox = [
      ...document.querySelectorAll<HTMLInputElement>(".filter-pop input"),
    ].at(-1);
    const next = document.querySelector<HTMLElement>("tr.row a.title");
    lastBox?.dispatchEvent(
      new FocusEvent("focusout", { bubbles: true, relatedTarget: next }),
    );
    await settle();
    expect(filter.getAttribute("aria-expanded")).toBe("false");
  });

  test("search narrows the list, says how many match, and Clear filters brings it back", async () => {
    await open([COUPON, ROUNDING, REFUND]);
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (search === null) throw new Error("no search");
    // Any word of the title matches.
    search.value = "discount restores";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(2);
    expect(text()).toContain("2 of 3 goals match “discount restores”");
    search.value = "graphql";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(0);

    click(button("Clear filters"));
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(3);
  });

  test("/ focuses the search", async () => {
    await open([COUPON]);
    press("/");
    await settle();
    expect(document.activeElement?.getAttribute("type")).toBe("search");
  });

  test("the status filter lists A8's six choices, takes Needs you, and says what matched", async () => {
    await open([COUPON, ROUNDING, REFUND, PAUSED]);
    const filter = document.querySelector<HTMLButtonElement>(".filter-button");
    if (filter === null) throw new Error("no filter");
    expect(filter.getAttribute("aria-haspopup")).toBe("true");
    click(filter);
    await settle();
    const labels = [...document.querySelectorAll(".filter-pop .check")].map(
      (each) => text(each).replace(/ \d+$/, ""),
    );
    expect(labels).toEqual([
      "Running",
      "Paused",
      "Completed · Met",
      "Completed · Not met",
      "Ended by operator",
      "Needs you",
    ]);
    const boxes = [
      ...document.querySelectorAll<HTMLInputElement>(".filter-pop input"),
    ];
    const attention = boxes.at(-1);
    attention?.click();
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(1);
    expect(text(filter)).toContain("Needs you");

    // Paused or Needs you.
    boxes[1]?.click();
    await settle();
    expect(document.querySelectorAll("tr.row").length).toBe(2);
    expect(text()).toContain(
      "2 of 4 goals match with status Paused, Needs you.",
    );
  });

  test("pages hold the rows per page, and the pager says which ones are shown", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      goalView({
        goalId: `goal_${String(index)}`,
        title: `Order total check ${String(index)}`,
        updatedAt: NOW - index * 60_000,
      }),
    );
    await open(many);
    // A8 G1's dropdown (bug-forge C2), not a native select.
    expect(document.querySelector(".pager select")).toBeNull();
    const size = document.querySelector<HTMLElement>(".page-size");
    if (size === null) throw new Error("no page size");
    click(size);
    await settle();
    const ten = [
      ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
    ].find((each) => text(each.querySelector(".label") ?? each) === "10");
    if (ten === undefined) throw new Error("no 10");
    click(ten);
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
    expect(items[1]).toContain("Start from built-in defaults");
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
    ][1];
    if (builtIn === undefined) throw new Error("no item");
    const readsBefore = fake.countOf("goalDefaults");
    click(builtIn);
    await settle();
    expect(app.goalDialogOpen).toBe(true);
    // The dialog reads the defaults again, so its version line is never stale.
    expect(fake.countOf("goalDefaults")).toBe(readsBefore + 1);
    expect(text()).toContain("Starts from the built-in defaults");
    app.goalTitle = "Check that a coupon cannot be applied twice.";
    await app.createGoal();
    const sent = fake.calls.find((call) => call.method === "createGoal");
    expect(JSON.stringify(sent?.args[2])).toContain(
      '"settingsFrom":"built_in"',
    );
  });

  test("Defaults opens Target settings › Goal defaults", async () => {
    const { app } = await open([COUPON]);
    click(button("Defaults"));
    await settle();
    expect(app.navItem).toBe("settings");
    expect(app.targetSettingsPage).toBe("goal-defaults");
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Settings",
    );
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Goal defaults",
    );
  });
});

describe("the goal page (A9)", () => {
  test("six tabs, each a link to its own URL, with the intent count and how many need you", async () => {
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
    // Its two proposals are answered on the Intents tab, not in the chat.
    expect(tabs[1]?.querySelector(".dot.warning")).toBeNull();
    expect(text(tabs[3] ?? document)).toBe("Intents 3 2");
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

  test("Overview: the full title, the goal actions, and End goal… confirms first", async () => {
    const { fake } = await open([COUPON], { goal: "goal_coupon" });
    expect(text(document.querySelector("h1.title") ?? document)).toBe(
      COUPON.title,
    );
    const actions = [
      ...document.querySelectorAll<HTMLButtonElement>(".actions button"),
    ].map(
      (each) =>
        `${text(each)}${each.disabled || each.getAttribute("aria-disabled") === "true" ? "(disabled)" : ""}`,
    );
    expect(actions).toEqual([
      "Pause",
      "Mark as complete",
      "End goal…",
      "Archive(disabled)",
      "Delete(disabled)",
    ]);
    // No chip while the goal runs (A9 H1, bug-forge C1 fix 1): the tabs say it.
    expect(document.querySelector(".titlebar .right .chip.running")).toBeNull();
    expect(
      text(document.querySelector(".titlebar .right") ?? document),
    ).not.toContain("Running");
    click(button("End goal…"));
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(text(dialog ?? document)).toContain("End this goal?");
    // What ending does now (slice 6d): what runs winds down; the goal chat stays.
    expect(text(dialog ?? document)).toContain(
      "Running workers and planner stages get 5 minutes to wrap up",
    );
    click(button("End goal", dialog ?? document));
    await settle();
    const sent = fake.calls.find((call) => call.method === "endGoal");
    expect(JSON.stringify(sent?.args[3])).toBe(
      JSON.stringify({ status: "ended", reason: "" }),
    );
  });

  test("Pause on Overview pauses, and a paused goal offers Resume and shows its chip", async () => {
    const { fake } = await open([COUPON, PAUSED], { goal: "goal_coupon" });
    click(button("Pause"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "pauseGoal");
    expect(JSON.stringify(sent?.args.slice(1))).toBe(
      JSON.stringify(["acme-corp", "goal_coupon", { paused: true }]),
    );
    expect(text()).toContain("Resume");
    expect(
      text(document.querySelector(".titlebar .right") ?? document),
    ).toContain("Paused");
  });

  test("Overview offers Start on a goal that has never run, and Resume once it has (bug-forge 5)", async () => {
    await open([FRESH, PAUSED], { goal: "goal_fresh" });
    const actions = () =>
      [
        ...(document
          .querySelector("#goal-actions")
          ?.parentElement?.querySelectorAll("button") ?? []),
      ].map((each) => (each.textContent ?? "").trim());
    expect(actions()).toContain("Start");
    expect(actions()).not.toContain("Resume");
  });

  test("a goal that has never run is described as not started, one that ran as paused (bug-forge A fix 1, L1)", async () => {
    // Overview, Planner and an empty Intents tab, for the never-run goal and the paused one.
    const words = async (
      goal: GoalView,
      tab: "overview" | "planner" | "intents",
    ) => {
      for (const each of mounted.splice(0)) each.destroy();
      // The fake reads no intents, so the Intents tab shows its empty state.
      await open([goal], { goal: goal.goalId, tab });
      return text();
    };
    const fresh = await words(FRESH, "overview");
    expect(fresh).toContain(
      "Not started: no planner rounds or attempts run until you start it.",
    );
    expect(fresh).not.toContain("Paused: no new planner rounds");
    const paused = await words(PAUSED, "overview");
    expect(paused).toContain(
      "Paused: no new planner rounds or attempts start.",
    );
    // Nothing winds down: the hint says no wrap-up happened (bug-forge B fix 1, N2).
    expect(paused).toContain(
      "Resume carries on the work the pause held; the goal chat stays open.",
    );
    expect(paused).not.toContain("asked to wrap up");

    const freshPlanner = await words(FRESH, "planner");
    expect(freshPlanner).toContain(
      "This goal has not started: it opens no rounds until you start it.",
    );
    expect(freshPlanner).not.toContain("until it is resumed");
    expect(await words(PAUSED, "planner")).toContain(
      "This goal is paused: it starts no new rounds until it is resumed.",
    );

    const freshIntents = await words(FRESH, "intents");
    expect(freshIntents).toContain(
      "No intents yet. Add one; it runs once you start the goal.",
    );
    expect(freshIntents).not.toContain("then run it");
    expect(await words(PAUSED, "intents")).toContain(
      "No intents yet. Add one; it runs once you resume the goal.",
    );
  });

  test("while its agents wind down the goal says so: Overview's line with the time left, the title bar's chip; End's dialog says the goal chat stays open (slice 6d)", async () => {
    const winding = goalView({
      ...PAUSED,
      windDown: {
        why: "paused",
        startedAt: Date.now() - 48_000,
        agents: 2,
        deadlineAt: Date.now() + 251_500,
      },
    });
    const { app } = await open([winding], {
      goal: winding.goalId,
      tab: "overview",
    });
    const words = text();
    expect(words).toContain("Pausing · 2 agents winding down · 4:12 left");
    expect(words).toContain("Paused · winding down");
    expect(words).toContain(
      "Its running workers and planner stage were asked to wrap up, and are stopped when their time runs out; the goal chat stays open.",
    );
    app.openGoalEnd();
    app.goalEndStatus = "ended";
    await settle();
    expect(text()).toContain(
      "Running workers and planner stages get 5 minutes to wrap up, then every worker and planner session is ended; your goal-agent chats stay open.",
    );
    expect(text()).not.toContain("The goal agent's session closes");
  });

  test("a goal resumed while its agents still wind down says Resumed on Overview, not Pausing (bug-forge B fix 1, L3)", async () => {
    const resumed = goalView({
      ...PAUSED,
      status: "running",
      windDown: {
        why: "paused",
        startedAt: Date.now() - 16_000,
        agents: 2,
        deadlineAt: Date.now() + 43_500,
      },
    });
    await open([resumed], { goal: resumed.goalId, tab: "overview" });
    const words = text();
    expect(words).toContain(
      "Resumed · 2 agents still winding down · 0:44 left",
    );
    expect(words).not.toContain("Pausing");
    expect(words).toContain("Running · winding down");
  });

  test("a waiting note's card on Overview says start on a goal that never ran, resume on one that ran (bug-forge B, phase A review 2)", async () => {
    const waiting = (fake: FakeServer) => {
      fake.onPlannerChannels = (_baseUrl, _targetId, goalId) =>
        ok({
          goalId,
          questions: [],
          notes: [
            {
              noteId: "pn_1",
              goalId,
              number: 1,
              text: "Try the export route with the account header.",
              intentIds: [],
              harnessSessionId: null,
              chatTitle: null,
              sentAt: NOW - 60_000,
              state: "waiting",
              resolution: null,
              rounds: [],
            },
          ],
        });
    };
    const words = async (goal: GoalView) => {
      for (const each of mounted.splice(0)) each.destroy();
      const { app } = await open([goal], {
        goal: goal.goalId,
        tab: "overview",
        before: waiting,
      });
      return { app, text: text() };
    };
    const fresh = await words(FRESH);
    expect(fresh.text).toContain(
      "The goal has not started, so no round starts until you start it.",
    );
    // The card the chat draws reads the same state, from the app.
    expect(fresh.app.plannerNote(1)?.state.detail).toBe(
      "The goal has not started, so no round starts until you start it.",
    );
    const paused = await words(PAUSED);
    expect(paused.text).toContain(
      "The goal is paused, so no round starts until it is resumed.",
    );
    expect(paused.text).not.toContain("has not started");
  });

  test("New intent is offered on a paused goal as on a running one, and not on an ended one (bug-forge 5)", async () => {
    const newIntent = () =>
      [...document.querySelectorAll("button")].some(
        (each) => (each.textContent ?? "").trim() === "New intent",
      );
    await open([FRESH], { goal: "goal_fresh", tab: "intents" });
    expect(newIntent()).toBe(true);
    for (const each of mounted.splice(0)) each.destroy();
    await open([COUPON], { goal: "goal_coupon", tab: "intents" });
    expect(newIntent()).toBe(true);
    for (const each of mounted.splice(0)) each.destroy();
    await open([REFUND], { goal: "goal_refund", tab: "intents" });
    expect(newIntent()).toBe(false);
  });

  test("“Mark as complete instead” ends it as met", async () => {
    const { fake } = await open([COUPON], { goal: "goal_coupon" });
    click(button("End goal…"));
    await settle();
    click(button("Mark as complete instead"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "endGoal");
    expect(JSON.stringify(sent?.args[3])).toBe(
      JSON.stringify({ status: "completed_met", reason: "" }),
    );
  });

  test("a completed goal shows how it finished, and the title bar its status", async () => {
    await open([REFUND], { goal: "goal_refund" });
    // A9 H1c's record, and Archive and Delete still under it (not built yet).
    expect(text()).toContain("Met · marked complete by you");
    expect(
      [...document.querySelectorAll(".overview .actions button")].map((b) =>
        (b.textContent ?? "").trim(),
      ),
    ).toEqual(["Archive", "Delete"]);
    expect(text()).toContain(
      "“A refund restores the coupon on every path we tried.”",
    );
    expect(document.body.innerHTML).not.toContain("End goal…");
    expect(
      text(document.querySelector(".titlebar .right") ?? document),
    ).toContain("Completed · Met");
  });

  test("the goal crumb lists at most five goals, most recent first, with their state", async () => {
    const goals = [
      COUPON,
      ...Array.from({ length: 6 }, (_, index) =>
        goalView({
          goalId: `goal_${String(index)}`,
          title: `Rounding check ${String(index)}.`,
          updatedAt: NOW - (index + 10) * 60_000,
        }),
      ),
    ];
    const { app } = await open(goals, { goal: "goal_coupon", tab: "intents" });
    // The crumb's button holds the goal's title, cut short by its width (A9 H1d: up to
    // 440px, an ellipsis), the whole title its tooltip (bug-forge C1).
    const crumb = [
      ...document.querySelectorAll<HTMLButtonElement>(".titlebar button"),
    ].find((each) => text(each).includes("single-use coupon"));
    if (crumb === undefined) throw new Error("no goal crumb");
    expect(crumb.classList.contains("long")).toBe(true);
    expect(crumb.querySelector(".crumb-text")?.getAttribute("title")).toContain(
      "Two checkouts",
    );
    click(crumb);
    await settle();
    const rows = [...document.querySelectorAll(".goal-option")].map((each) =>
      text(each),
    );
    expect(rows.length).toBe(5);
    expect(rows[0]).toContain("Needs you · 2");
    // Each row's title, cut to one line, is whole on hover (bug-forge C2).
    expect(
      document
        .querySelectorAll(".goal-option .goal-name")[1]
        ?.getAttribute("title"),
    ).toBe("Rounding check 0.");
    // So is the target's crumb.
    expect(
      document.querySelector(".titlebar .crumb-text")?.getAttribute("title"),
    ).toBe(app.selected?.name);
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

  test("the switcher walks by arrow keys, Enter opens the highlighted row, and focus lands on the crumb", async () => {
    const goals = [
      COUPON,
      ...Array.from({ length: 3 }, (_, index) =>
        goalView({
          goalId: `goal_${String(index)}`,
          title: `Rounding check ${String(index)}.`,
          updatedAt: NOW - (index + 10) * 60_000,
        }),
      ),
    ];
    const { app } = await open(goals, { goal: "goal_coupon" });
    const crumb = [
      ...document.querySelectorAll<HTMLButtonElement>(".titlebar button"),
    ].find((each) => text(each).includes("single-use coupon"));
    if (crumb === undefined) throw new Error("no goal crumb");
    click(crumb);
    await settle();
    const search = document.activeElement as HTMLElement;
    expect(search.tagName).toBe("INPUT");
    const key = (target: Element, name: string) =>
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: name, bubbles: true }),
      );
    key(search, "ArrowDown");
    key(document.activeElement ?? search, "ArrowDown");
    key(document.activeElement ?? search, "ArrowDown");
    await settle();
    // Rows are most recently active first: the coupon goal, then goal_0, goal_1…
    expect(text(document.activeElement ?? document)).toContain(
      "Rounding check 1.",
    );
    // ArrowUp walks back, and from the first row returns to the search.
    key(document.activeElement ?? search, "ArrowUp");
    await settle();
    expect(text(document.activeElement ?? document)).toContain(
      "Rounding check 0.",
    );
    key(document.activeElement ?? search, "ArrowDown");
    await settle();
    // Enter on the highlighted row is a press of that row, not of the top match.
    click(document.activeElement as HTMLElement);
    await settle();
    await settle();
    expect(app.openGoalId).toBe("goal_1");
    expect(document.activeElement?.tagName).not.toBe("BODY");
    expect(document.activeElement?.getAttribute("aria-haspopup")).toBe(
      "dialog",
    );
  });
});

/** The built-in record with one challenger on `model` before the main agent. */
const withChallenger = (model: string | null): GoalSettings => ({
  ...builtInGoalSettings(),
  plannerChain: [
    {
      definitionId: CHALLENGER_DEFINITION_ID,
      brief: "Look for a second checkout that reuses the coupon.",
      pill: { harness: "pi", model, thinking: null },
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
    expect(strip).toContain("Started from goal defaults v7 in Target settings");
    expect(strip).toContain("changed since: planner chain");
    expect(strip).toContain("Reset to defaults");
    expect(strip).toContain("Save as defaults");
    // No goal agent section and no title field on a goal's tab.
    expect(text()).not.toContain("Goal agent");
    // The ceiling is the server's, shown and not set.
    expect(text()).toContain("Ceiling 320,000 characters · set by the server");
    expect(text()).toContain("End as not met");
    expect(text()).toContain("Default worker");
  });

  test("every switch on the form has a non-empty accessible name", async () => {
    await open([COUPON], { goal: "goal_coupon", tab: "settings" });
    const switches = [
      ...document.querySelectorAll<HTMLInputElement>('input[role="switch"]'),
    ];
    expect(switches.length).toBe(8);
    expect(switches.map(accessibleName)).toEqual([
      "Fallback main agent",
      "New intents need my approval",
      "Fallback worker",
      "Re-send state after a compaction",
      "Observations",
      "Completed and rejected intents, with their conditions",
      "Summaries of every worker attempt",
      "Plan automatically",
    ]);
  });

  test("a challenger with no brief is marked on its row and Save waits; the server's refusal is shown next to its field", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    click(button("Add challenger"));
    await settle();
    const brief = document.querySelector<HTMLInputElement>(
      'input[aria-label="One-line brief for Challenger 1"]',
    );
    expect(brief?.getAttribute("aria-invalid")).toBe("true");
    expect(text(document.querySelector(".chain .row") ?? document)).toContain(
      "Challenger 1 needs a one-line brief.",
    );
    const save = button("Save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    // A brief, then a refusal the form could not see coming (another tab removed the
    // harness): the server's problem is shown on the row it names.
    if (brief === null) throw new Error("no brief");
    brief.value = "Race two checkouts.";
    brief.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    fake.onSaveGoalSettings = () =>
      refused(
        new GoalSettingsInvalid({
          record: "goal_coupon",
          problems: [
            {
              path: "plannerChain.0.pill",
              message:
                "Challenger 1 names the harness 'gone', which this server does not configure.",
            },
          ],
          detail:
            "Challenger 1 names the harness 'gone', which this server does not configure.",
        }),
      );
    click(button("Save"));
    await settle();
    expect(text(document.querySelector(".chain .row") ?? document)).toContain(
      "names the harness 'gone'",
    );
  });

  test("the controls that run now say nothing of a later release; the ones that do not still say so (goal port P3, B1)", async () => {
    await open([COUPON], { goal: "goal_coupon", tab: "settings" });
    const fieldOf = (heading: string): Element | null =>
      [...document.querySelectorAll(".field")].find((field) =>
        (field.querySelector("h3")?.textContent ?? "").includes(heading),
      ) ?? null;
    const saysLater = (heading: string): boolean =>
      (fieldOf(heading)?.textContent ?? "").includes(
        "applied from a later release",
      );
    for (const live of [
      "Intents per round",
      "New intents need my approval",
      "End as not met",
      "Default worker",
      // Live since slice 6c (goal port B1).
      "Plan automatically",
      "Run at most",
    ]) {
      expect(fieldOf(live), live).not.toBeNull();
      expect(saysLater(live), live).toBe(false);
    }
    for (const later of ["Include in the briefing"]) {
      expect(fieldOf(later), later).not.toBeNull();
      expect(saysLater(later), later).toBe(true);
    }
  });

  test("Plan automatically says dispatch runs only while it is on, and that with it off a waiting intent keeps Not met from counting (goal port D1)", async () => {
    await open([COUPON], { goal: "goal_coupon", tab: "settings" });
    const field = [...document.querySelectorAll(".field")].find((each) =>
      (each.querySelector("h3")?.textContent ?? "").includes(
        "Plan automatically",
      ),
    );
    const words = text(field ?? document).replace(/\s+/g, " ");
    // Said in one short line each (bug-forge C2: no long notes on the tabs).
    expect(words).toContain("start open intents by themselves.");
    expect(words).toContain(
      "Off: open intents wait for your Run, and End as not met never counts.",
    );
  });

  test("beside the goal's Run at most, the target's: said, and set in Target settings (goal port W1)", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    void fake;
    const field = [...document.querySelectorAll(".field")].find((each) =>
      (each.querySelector("h3")?.textContent ?? "").includes("Run at most"),
    );
    expect(text(field?.querySelector(".target-max") ?? undefined)).toBe(
      "And at most 1 at once across all this target's goals: Run at most (whole target), in Target settings › Goal defaults.",
    );
  });

  test("the target's Run at most follows what the server says", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
      before: (each) => {
        each.onGoalSettings = (_b, _t, goalId) =>
          ok(goalSettingsView({ goalId, targetMaxConcurrent: 3 }));
      },
    });
    void fake;
    expect(text(document.querySelector(".target-max") ?? undefined)).toContain(
      "And at most 3 at once",
    );
  });

  test("a goal's Run at most above the target's says it is held back, and raises the target's from there without losing the draft (round runlimit)", async () => {
    const { app, fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    const note = (): Element => {
      const found = document.querySelector(".target-max");
      if (found === null) throw new Error("no note");
      return found;
    };
    const input = document.getElementById(
      "settings-max-concurrent",
    ) as HTMLInputElement | null;
    if (input === null) throw new Error("no field");
    const type = async (value: string): Promise<void> => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    };
    // Not above it: no warning, no button; the words lead to the setting.
    expect(note().classList.contains("held-back")).toBe(false);
    expect(note().querySelector("button")).toBeNull();
    expect(note().querySelector("a")?.getAttribute("href")).toBe(
      "/t/acme-corp/settings/goal-defaults",
    );
    await type("2");
    expect(note().classList.contains("held-back")).toBe(true);
    expect(text(note())).toStartWith(
      "The target's limit holds this back: at most 1 at once across all this target's goals, whatever is set here.",
    );
    // A number no limit can take is not offered.
    await type("99");
    expect(note().querySelector("button")).toBeNull();
    await type("2");
    fake.onSaveTargetRunLimit = () =>
      refused(
        new GoalSettingsInvalid({
          record: "target",
          problems: [],
          detail: "It could not be saved.",
        }),
      );
    click(button("Raise the target's limit to 2"));
    await settle();
    expect(text(note().querySelector('[role="alert"]') ?? undefined)).toBe(
      "It could not be saved.",
    );
    fake.onSaveTargetRunLimit = (_b, targetId, maxConcurrent) =>
      ok({ targetId, maxConcurrent, updatedAt: NOW });
    click(button("Raise the target's limit to 2"));
    await settle();
    expect(
      fake.calls
        .filter((call) => call.method === "saveTargetRunLimit")
        .at(-1)
        ?.args.slice(1),
    ).toEqual(["acme-corp", 2]);
    expect(note().classList.contains("held-back")).toBe(false);
    expect(text(note())).toStartWith("And at most 2 at once");
    // The goal's own number is still the operator's unsaved one, and nothing else was saved.
    expect(input.isConnected && input.value).toBe("2");
    expect(document.activeElement?.id).toBe("settings-max-concurrent");
    expect(text()).toContain("Unsaved changes");
    expect(fake.calls.some((call) => call.method === "saveGoalSettings")).toBe(
      false,
    );
    expect(app.goalSettings.goal?.targetMaxConcurrent).toBe(2);
  });

  test("adding a challenger and saving sends the chain with the main agent last", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    // The chain runs (goal-loop slice 4a): no "later release" line on it (goal port P3).
    expect(text()).not.toContain("Challengers run from a later release");
    expect(text()).not.toContain("a round runs the main agent alone");
    click(button("Add challenger"));
    await settle();
    // An empty brief is a problem until it is filled in.
    expect(text()).toContain("One thing to fix before saving");
    const box = document.querySelector<HTMLInputElement>(
      'input[aria-label="One-line brief for Challenger 1"]',
    );
    if (box === null) throw new Error("no brief");
    // The definition pill names the built-in challenger, and the row has one model pill.
    expect(text(document.querySelector(".chain .definition") ?? document)).toBe(
      "challenger",
    );
    box.value = "Try the coupon on a split order.";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings; version: number };
    expect(draft.version).toBe(1);
    expect(
      draft.settings.plannerChain.map((each) => each.definitionId),
    ).toEqual(["challenger", "main-agent"]);
    expect(draft.settings.plannerChain[0]?.brief).toBe(
      "Try the coupon on a split order.",
    );
  });

  test("the Triage section names the triager and its pill; a save sends it; the same model as the default worker is a warning, never a problem", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    const section = document
      .querySelector("#settings-triage")
      ?.closest("section");
    expect(text(section?.querySelector(".about") ?? document)).toBe(
      // The rows say what board A15 says (F6b-2 review 1, n12).
      "Triager Checks a worker's positive against the requests it cites, while the worker waits. It can dismiss a claim with its reason, up to three times.",
    );
    // The built-in definition is offered and loaded: no problem is marked on the row.
    const picker = section?.querySelector(".worker-definition");
    expect(picker?.getAttribute("aria-label")).toBe(
      "Triager definition: triager",
    );
    expect(picker?.classList.contains("missing")).toBe(false);
    expect(text(section ?? document)).not.toContain(
      "not in this target's loaded agent definitions",
    );
    // Both pills are the server default here, so the check is by the claimant's model.
    expect(
      [...(section?.querySelectorAll(".field-warning") ?? [])].map((each) =>
        text(each),
      ),
    ).toEqual([
      // bit's default for a triager resolves to Pi on this server (no Haiku, no GLM
      // Flash: the first model of the first instance). A Pi check is confined to reading
      // since Follow-ups H, so nothing says it is not (it did since F4 review 1, M1).
      "Same model as the default worker — a check by the model that made the claim adds little.",
      // The report reviewer's default is the triager's, on the default worker's model, so
      // it is warned of that (F6b-2, A15 S3), and of nothing else.
      "Same model as the default worker — a review by the model that wrote the report adds little.",
    ]);
    // The section says what both checks are and what they default to (A15 S1).
    expect(
      text(section?.querySelector("[data-part='triage-note']") ?? document),
    ).toBe(
      // On a goal's own settings it also says when a change applies, once (A15 S2).
      "Every positive is checked before it counts. Both run inside the worker's submission, each in a fresh session. By default both use the highest Haiku model available, else the highest GLM Flash, else the first model of your first instance. Applies to the next submission; one being checked keeps the agents it started with.",
    );
    // A Pi check carries no full-access mark (Follow-ups H) …
    expect(section?.querySelector(".pill-picker .full-access")).toBeNull();
    expect(text(section ?? document)).not.toContain("not confined");
    // … while the default worker, which stays full on Pi, still does, in Pi's words.
    const workers = [...document.querySelectorAll("section")].find(
      (each) => text(each.querySelector("h2") ?? document) === "Workers",
    );
    expect(
      workers
        ?.querySelector(".pill-picker .full-access")
        ?.getAttribute("title") ?? "no mark",
    ).toBe("Pi has no permission gate: it can run any command.");
    document
      .querySelector<HTMLInputElement>("#settings-plan-automatically")
      ?.click();
    await settle();
    // A warning does not hold Save.
    expect((button("Save") as HTMLButtonElement).disabled).toBe(false);
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings };
    expect(draft.settings.triager).toEqual({
      definitionId: "triager",
      pill: { harness: null, model: null, thinking: null },
    });
  });

  test("the report reviewer's row (findings loop F6b-1) names its definition and pill beside the triager's; a change is sent with the save", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    const row = document.querySelector('[data-field="report-reviewer"]');
    expect(row?.closest("section")?.querySelector("h2")?.textContent).toBe(
      "Triage and review",
    );
    expect(text(row?.querySelector(".about") ?? document)).toBe(
      "Report reviewer Checks every claim in a finding report against the proofs. It never edits the report: it returns it to the worker with what is missing.",
    );
    const picker = row?.querySelector(".worker-definition");
    expect(picker?.getAttribute("aria-label")).toBe(
      "Report reviewer definition: report-reviewer",
    );
    expect(picker?.classList.contains("missing")).toBe(false);
    // On its default it reads bit's default for a check, as the triager's does.
    const pill = row?.querySelector<HTMLElement>(
      'button[aria-label^="Report reviewer harness, model and thinking"]',
    );
    expect(pill?.getAttribute("title") ?? "").toStartWith(
      "bit's default for a check:",
    );
    document
      .querySelector<HTMLInputElement>("#settings-plan-automatically")
      ?.click();
    await settle();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings };
    expect(draft.settings.reportReviewer).toEqual({
      definitionId: "report-reviewer",
      pill: { harness: null, model: null, thinking: null },
    });
  });

  /* ── The butler's row (surface tree ST3b-1) ──────────────────────────────── */

  const butlerField = () =>
    document.querySelector<HTMLElement>('[data-field="butler"]') ?? undefined;
  const butlerPill = () =>
    butlerField()?.querySelector<HTMLElement>(
      'button[aria-label^="Butler harness, model and thinking"]',
    ) ?? undefined;
  const withButler = (
    pill: GoalSettings["butler"]["pill"],
    main: GoalSettings["butler"]["pill"] = {
      harness: "claude-code",
      model: null,
      thinking: "high",
    },
    definitionId = "butler",
  ): GoalSettings => {
    const base = builtInGoalSettings();
    return {
      ...base,
      plannerChain: base.plannerChain.map((entry) => ({
        ...entry,
        pill: main,
      })),
      butler: { definitionId, pill },
    };
  };
  const openButler = async (settings: GoalSettings) => {
    const result = await open([COUPON]);
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(goalSettingsView({ goalId, settings }));
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    return result;
  };

  test("the Butler row leads the Planner section: its definition, and a pill that follows the main agent's until it names its own", async () => {
    await openButler(
      withButler({ harness: null, model: null, thinking: null }),
    );
    const section = document
      .querySelector("#settings-planner")
      ?.closest("section");
    // Before the chain, since it runs before it.
    const field = butlerField();
    const chain = section?.querySelector(".chain-field");
    expect(field).toBeDefined();
    expect(
      (field?.compareDocumentPosition(chain as Node) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(text(field?.querySelector(".about") ?? undefined)).toBe(
      "Butler Runs before the chain, in a session of its own, only when a worker of the goal is running or a note of yours is unresolved: it steers or stops a worker going astray and resolves housekeeping notes. A round with neither skips it. A change applies from the next round.",
    );
    expect(
      field?.querySelector(".worker-definition")?.getAttribute("aria-label"),
    ).toBe("Butler definition: butler");
    // No harness or model of its own: it reads as the main agent's pill, and says so.
    expect(text(butlerPill())).toBe("Claude Code › claude-sonnet-5 › High");
    expect(
      text(field?.querySelector('[data-butler="follows"]') ?? undefined),
    ).toBe("Same as the main agent");
    expect(
      field?.querySelector(".pill-picker")?.getAttribute("title") ?? "",
    ).toStartWith(
      "Same as the main agent: Claude Code › claude-sonnet-5 › High. Pick a harness or a model to give it its own.",
    );
    expect(text(field)).not.toContain("Use the main agent's");
    expect(text(document)).not.toContain("to fix before saving");
  });

  test("a butler on a pill of its own shows it, and Use the main agent's clears it; the save sends the row", async () => {
    const { fake } = await openButler(
      withButler({
        harness: "pi",
        model: "openai/gpt-5.6-sol",
        thinking: null,
      }),
    );
    expect(text(butlerPill())).toBe("Pi › openai/gpt-5.6-sol");
    expect(butlerField()?.querySelector('[data-butler="follows"]')).toBeNull();
    click(button("Use the main agent's", butlerField()));
    await settle();
    expect(text(butlerPill())).toBe("Claude Code › claude-sonnet-5 › High");
    expect(
      text(
        butlerField()?.querySelector('[data-butler="follows"]') ?? undefined,
      ),
    ).toBe("Same as the main agent");
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings };
    expect(draft.settings.butler).toEqual({
      definitionId: "butler",
      pill: { harness: null, model: null, thinking: null },
    });
  });

  test("a thinking level of its own is kept on the main agent's model, and said in the pill's title", async () => {
    await openButler(
      withButler({ harness: null, model: null, thinking: "max" }),
    );
    expect(text(butlerPill())).toBe("Claude Code › claude-sonnet-5 › Max");
    expect(
      text(
        butlerField()?.querySelector('[data-butler="follows"]') ?? undefined,
      ),
    ).toBe("Same as the main agent");
    expect(
      butlerField()?.querySelector(".pill-picker")?.getAttribute("title") ?? "",
    ).toContain("(its own thinking level)");
  });

  test("a butler definition this target does not load is marked on its row and holds Save", async () => {
    await openButler(
      withButler(
        { harness: null, model: null, thinking: null },
        undefined,
        "night-butler",
      ),
    );
    expect(
      [...(butlerField()?.querySelectorAll(".field-problem") ?? [])].map(
        (each) => text(each),
      ),
    ).toEqual([
      "The butler names 'night-butler', which is not in this target's loaded agent definitions.",
    ]);
    expect(
      butlerField()?.querySelector(".worker-definition")?.className ?? "",
    ).toContain("missing");
    // Placed on the row, so the footer counts it as marked above.
    document
      .querySelector<HTMLInputElement>("#settings-plan-automatically")
      ?.click();
    await settle();
    expect(text()).toContain(
      "One thing to fix before saving: it is marked above.",
    );
    expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
  });

  test("the two compaction settings sit with the workers: said in full, sent on a save, and a number out of range holds Save (findings loop PC)", async () => {
    const { fake } = await open([COUPON], {
      goal: "goal_coupon",
      tab: "settings",
    });
    const resend = document.querySelector<HTMLInputElement>(
      "#settings-compaction-resend",
    );
    const handOff = document.querySelector<HTMLInputElement>(
      "#settings-compaction-hand-off",
    );
    if (resend === null || handOff === null) throw new Error("no rows");
    // Both are rows of the Workers section, after the default worker.
    const section = resend.closest("section");
    expect(text(section?.querySelector("h2") ?? document)).toBe("Workers");
    expect(handOff.closest("section") === section).toBe(true);
    expect(
      text(resend.closest(".field")?.querySelector(".about") ?? document),
    ).toBe(
      "Re-send state after a compaction When a harness compacts a session, bit sends it again what it must not lose: a worker its intent's exact question, how it ends and what is contested; the goal agent the approved facts. Off: nothing is re-sent. An attempt keeps the setting it started with.",
    );
    expect(text(handOff.closest(".field") ?? document)).toBe(
      "Hand off after After this many compactions bit asks a worker to end its attempt with a handoff summary, so the next worker starts in a fresh session. One still running at its next compaction is wound down. A request its session has not read yet is repeated at the next two compactions; at the third compaction after this number bit winds the attempt down whether or not the request was read. compactions of an attempt's session",
    );
    // The built-in values: on, and five.
    expect(resend.checked).toBe(true);
    expect(handOff.value).toBe("5");
    expect(handOff.min).toBe("1");
    expect(handOff.max).toBe("50");

    // Out of range: said beside the field, and Save waits.
    handOff.value = "0";
    handOff.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(
      text(
        handOff.closest(".field")?.querySelector(".field-problem") ?? document,
      ),
    ).toBe("Hand off after is a whole number of compactions from 1 to 50.");
    expect(text()).toContain("One thing to fix before saving");
    expect((button("Save") as HTMLButtonElement).disabled).toBe(true);

    handOff.value = "2";
    handOff.dispatchEvent(new Event("input", { bubbles: true }));
    resend.click();
    await settle();
    expect(
      handOff.closest(".field")?.querySelector(".field-problem"),
    ).toBeNull();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalSettings");
    const draft = sent?.args[3] as { settings: GoalSettings };
    expect(draft.settings.compaction).toEqual({
      resendState: false,
      handOffAfter: 2,
    });
  });

  test("the Workers section has no Workers' observations row: every worker is a pushed one (Follow-ups E)", async () => {
    await open([COUPON], { goal: "goal_coupon", tab: "settings" });
    const workers = [...document.querySelectorAll("section")].find(
      (section) => text(section.querySelector("h2") ?? document) === "Workers",
    );
    if (workers === undefined) throw new Error("no Workers section");
    expect(text(workers)).not.toContain("Workers' observations");
    expect(text(workers)).not.toContain("Pulled");
    expect(
      document.querySelector('[name="settings-worker-observations"]'),
    ).toBeNull();
  });

  test("a triager and a report reviewer carry no not-confined warning and no full-access mark, on Claude Code and on Pi alike (Follow-ups H)", async () => {
    const result = await open([COUPON]);
    const on = (harness: string): GoalSettings => ({
      ...builtInGoalSettings(),
      triager: {
        definitionId: "triager",
        pill: { harness, model: null, thinking: null },
      },
      reportReviewer: {
        definitionId: "report-reviewer",
        pill: { harness, model: null, thinking: null },
      },
    });
    const section = () =>
      document.querySelector("#settings-triage")?.closest("section");
    let version = 1;
    for (const harness of ["claude-code", "pi"]) {
      result.fake.onGoalSettings = (_b, _t, goalId) =>
        ok(goalSettingsView({ goalId, version, settings: on(harness) }));
      version += 1;
      result.app.openGoal("goal_coupon", "chat");
      await settle();
      result.app.openGoal("goal_coupon", "settings");
      await settle();
      const triage = section();
      expect(triage === null || triage === undefined).toBe(false);
      expect(
        [
          ...(triage?.querySelectorAll(
            '[data-warning="triager-unconfined"], [data-warning="reviewer-unconfined"]',
          ) ?? []),
        ].length,
      ).toBe(0);
      expect(triage?.querySelector(".pill-picker .full-access")).toBeNull();
      expect(text(triage ?? document)).not.toContain("not confined");
      expect(text(triage ?? document)).not.toContain("running commands");
      expect(text(document)).not.toContain("to fix before saving");
    }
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
    const warnings = [...document.querySelectorAll(".chain p.warning")].map(
      (each) => text(each),
    );
    expect(warnings).toEqual([
      "Same model as Main agent — a second look from the same model adds little.",
      "Same model as Challenger 1 — a second look from the same model adds little.",
    ]);
    // Both pills are marked too.
    expect(document.querySelectorAll(".chain .chip.warning").length).toBe(2);
  });

  test("the grip reorders by keyboard and keeps focus on the moved row", async () => {
    const result = await open([COUPON]);
    const two: GoalSettings = {
      ...builtInGoalSettings(),
      plannerChain: [
        {
          definitionId: CHALLENGER_DEFINITION_ID,
          brief: "first",
          pill: { harness: null, model: null, thinking: null },
        },
        {
          definitionId: CHALLENGER_DEFINITION_ID,
          brief: "second",
          pill: { harness: null, model: "openai/gpt-5.6-sol", thinking: null },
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
      ...document.querySelectorAll<HTMLInputElement>(".chain input.brief"),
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
    await fillBrief(1, "Race two checkouts with one coupon.");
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
                definitionId: "reviewer-old",
              },
              ...settings.plannerChain.slice(1),
            ],
          },
        }),
      );
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    expect(text()).toContain(
      "Challenger 1 names 'reviewer-old', which is not in this target's loaded agent definitions.",
    );
  });
});

describe("fix round 2: the check's scope, its warnings, and focus", () => {
  test("on a goal's tab, a goal-agent problem is neither counted nor blocking; the defaults page checks it", async () => {
    const unlisted = {
      ...builtInGoalSettings(),
      goalAgent: {
        harness: "claude-code",
        model: "claude-unlisted",
        thinking: null,
      },
    };
    const result = await open([COUPON]);
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(goalSettingsView({ goalId, settings: unlisted }));
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    // An edit elsewhere: the bar has nothing to fix, and Save is enabled.
    const toggle = document.querySelector<HTMLInputElement>(
      "#settings-plan-automatically",
    );
    toggle?.click();
    await settle();
    expect(text(document.querySelector(".bar") ?? document)).toContain(
      "Unsaved changes",
    );
    expect(text()).not.toContain("to fix before saving");
    expect((button("Save") as HTMLButtonElement).disabled).toBe(false);

    // The defaults page shows the goal agent, so it checks it: stored and unchanged, the
    // unlisted model is the server's warning (fuq, R1-M1), and nothing holds Save.
    const kept =
      "The goal agent names the model 'claude-unlisted', which Claude Code does not list now; it is kept, and runs on it name it as stored until it is changed.";
    result.fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 3,
          settings: unlisted,
          warnings: [{ path: "goalAgent", message: kept }],
        }),
      );
    result.app.openTargetSettings();
    await settle();
    expect(text()).toContain(kept);
    expect(text()).not.toContain("to fix before saving");
    expect(text()).not.toContain(
      "The goal agent names the model 'claude-unlisted', which Claude Code does not list.",
    );
  });

  test("a pill on a harness that is down shows a warning beside its row and does not hold Save", async () => {
    const result = await open([COUPON], { piDown: true });
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          // What the server answers for this record while Pi is down.
          warnings: [
            {
              path: "plannerChain.0.pill",
              message:
                "Pi is not available right now; this choice is kept and checked again when it is.",
            },
          ],
          settings: {
            ...builtInGoalSettings(),
            plannerChain: [
              {
                definitionId: CHALLENGER_DEFINITION_ID,
                brief: "Race two checkouts.",
                pill: {
                  harness: "pi",
                  model: "anthropic/claude-opus-5",
                  thinking: "high",
                },
              },
              ...builtInGoalSettings().plannerChain,
            ],
          },
        }),
      );
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    expect(text(document.querySelector(".chain .row") ?? document)).toContain(
      "Pi is not available right now; this choice is kept and checked again when it is.",
    );
    document
      .querySelector<HTMLInputElement>("#settings-plan-automatically")
      ?.click();
    await settle();
    expect((button("Save") as HTMLButtonElement).disabled).toBe(false);
    expect(text()).not.toContain("to fix before saving");
  });

  test("Pin keeps focus on that row's Pin as the row moves band, and a busy Pause is aria-disabled, not disabled", async () => {
    const { fake } = await open([COUPON, ROUNDING]);
    fake.onPinGoal = (_b, targetId, goalId, draft) =>
      ok({ ...COUPON, targetId, goalId, pinned: draft.pinned });
    const pin = pinOf(COUPON.title);
    pin.focus();
    click(pin);
    await settle();
    await settle();
    // The row is in the Pinned band now, and focus followed it.
    const moved = pinOf(COUPON.title);
    expect(moved.closest("tbody")?.getAttribute("aria-label")).toBe("Pinned");
    expect(document.activeElement === moved).toBe(true);

    const release = fake.hold("pauseGoal");
    const pause = button(`Pause ${COUPON.title}`);
    pause.focus();
    click(pause);
    await settle();
    expect(pause.hasAttribute("disabled")).toBe(false);
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement === pause).toBe(true);
    release();
    await settle();
    await settle();
    expect(document.activeElement?.getAttribute("data-goal-action")).toBe(
      "pause",
    );
  });

  test("the switcher always lists the current goal, checked, at H1d's width", async () => {
    const goals = [
      COUPON,
      ...Array.from({ length: 6 }, (_, index) =>
        goalView({
          goalId: `goal_${String(index)}`,
          title: `Newer goal ${String(index)}.`,
          updatedAt: NOW - index * 1_000,
        }),
      ),
    ];
    await open(goals, { goal: "goal_coupon" });
    const crumb = [
      ...document.querySelectorAll<HTMLButtonElement>(".titlebar button"),
    ].find((each) => text(each).includes("single-use coupon"));
    if (crumb === undefined) throw new Error("no goal crumb");
    click(crumb);
    await settle();
    const rows = [...document.querySelectorAll(".goal-option")];
    expect(rows.length).toBe(5);
    expect(text(rows[0] ?? document)).toContain("single-use coupon");
    expect(rows[0]?.getAttribute("aria-current")).toBe("true");
    expect(
      (document.querySelector('.picker[role="dialog"]') as HTMLElement | null)
        ?.style.width,
    ).toBe("560px");
  });

  test("the New goal dialog opens with focus in the Goal field", async () => {
    await open([COUPON]);
    click(document.querySelector(".split-main") as HTMLElement);
    await settle();
    expect(document.activeElement?.id).toBe("goal-objective");
  });

  test("T1 says new goals copy the chain, and puts End as not met before Intents per round", async () => {
    const { app } = await open([COUPON]);
    app.openTargetSettings();
    await settle();
    expect(text()).toContain("New goals copy this chain");
    expect(text()).not.toContain("Applies from the next round");
    const order = [...document.querySelectorAll(".field h3")]
      .map((each) => text(each))
      .filter((words) =>
        [
          "End as not met",
          "Intents per round",
          "New intents need my approval",
        ].includes(words),
      );
    expect(order).toEqual([
      "End as not met",
      "Intents per round",
      "New intents need my approval",
    ]);
  });
});

describe("fix round 3: row action failures, per-row busy, one source of warnings", () => {
  test("a failed Pin says which goal and why on the list's status line; the next success clears it", async () => {
    const { fake } = await open([COUPON, ROUNDING]);
    fake.onPinGoal = () =>
      refused(
        new GoalNotFound({
          targetId: "acme-corp",
          goalId: "goal_coupon",
          detail: "no goal 'goal_coupon' is recorded in this target",
        }),
      );
    click(pinOf(COUPON.title));
    await settle();
    const line = document.querySelector('.row-action-status[role="status"]');
    expect(text(line ?? document)).toContain(
      "Could not pin “Check that a single-use coupon",
    );
    expect(text(line ?? document)).toContain(
      "no goal 'goal_coupon' is recorded in this target",
    );
    fake.onPinGoal = (_b, targetId, goalId, draft) =>
      ok({ ...COUPON, targetId, goalId, pinned: draft.pinned });
    click(pinOf(COUPON.title));
    await settle();
    expect(text(document.querySelector(".row-action-status") ?? document)).toBe(
      "",
    );
  });

  test("a refused Start on a goal that never ran says start, a refused Resume says resume (bug-forge A fix 1, L1)", async () => {
    const { fake } = await open([FRESH, PAUSED]);
    fake.onPauseGoal = (_b, targetId, goalId) =>
      refused(
        new GoalRefused({
          reason: "already_ended",
          goalId,
          detail: `goal ${goalId} in ${targetId} has ended`,
        }),
      );
    const line = () =>
      text(
        document.querySelector('.row-action-status[role="status"]') ?? document,
      );
    click(button(`Start ${FRESH.title}`));
    await settle();
    expect(line()).toContain("Could not start “Map which admin routes");
    click(button(`Resume ${PAUSED.title}`));
    await settle();
    expect(line()).toContain("Could not resume “Compare the public GraphQL");
  });

  test("while one row's Pin is out, another row's Pin and Pause stay usable", async () => {
    const { fake } = await open([COUPON, PAUSED]);
    const release = fake.hold("pinGoal");
    click(pinOf(COUPON.title));
    await settle();
    expect(pinOf(COUPON.title).getAttribute("aria-disabled")).toBe("true");
    expect(pinOf(PAUSED.title).getAttribute("aria-disabled")).toBe(null);
    expect(button(`Resume ${PAUSED.title}`).getAttribute("aria-disabled")).toBe(
      null,
    );
    click(button(`Resume ${PAUSED.title}`));
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "pauseGoal").length,
    ).toBe(1);
    release();
    await settle();
  });

  test("the New goal dialog says the defaults are loading until they land", async () => {
    const { fake } = await open([COUPON]);
    const release = fake.hold("goalDefaults");
    click(document.querySelector(".split-main") as HTMLElement);
    await settle();
    expect(text(document.querySelector(".source") ?? document)).toContain(
      "loading the target's defaults…",
    );
    release();
    await settle();
    await settle();
    expect(text(document.querySelector(".source") ?? document)).toContain(
      "built-in ones until you save some",
    );
  });

  test("the form shows the server's warnings for the record it answered with", async () => {
    const result = await open([COUPON]);
    result.fake.onGoalSettings = (_b, _t, goalId) =>
      ok(
        goalSettingsView({
          goalId,
          warnings: [
            {
              path: "defaultWorker.pill",
              message:
                "Pi is not available right now; this choice is kept and checked again when it is.",
            },
          ],
        }),
      );
    result.app.openGoal("goal_coupon", "settings");
    await settle();
    // The browser's own harness list says Pi is ready; the server knows better.
    expect(text()).toContain(
      "Pi is not available right now; this choice is kept and checked again when it is.",
    );
  });

  test("T1's End as not met is one line, with no quota clause (quotas are not built)", async () => {
    const { app } = await open([COUPON]);
    app.openTargetSettings();
    await settle();
    expect(text()).toContain(
      "Rounds in which the whole chain found nothing new.",
    );
    expect(text()).not.toContain("quota");
    expect(text()).not.toContain("Nothing new: no stage drafted an intent");
  });
});

describe("Target settings › Goal defaults (A10 T1)", () => {
  test("its own nav lists Goal defaults, Agents and Briefs; no goal header or tabs; the version line, the Goal agent section, and a save over the version on screen", async () => {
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
    app.openTargetSettings();
    await settle();
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    const nav = [
      ...document.querySelectorAll('nav[aria-label="Target settings"] a'),
    ].map((each) => text(each));
    // Agents is the agent definitions folder (goal port slice F); Briefs is its briefs/
    // half (bug-forge E). Quotas stays hidden.
    expect(nav).toEqual(["Goal defaults", "Agents", "Briefs"]);
    expect(text()).toContain("v7 · edited by you");
    // The goal agent's pill: definition, then harness › model › thinking.
    expect(text()).toContain("goal-agent");
    expect(
      text(
        document.querySelector(
          'button[aria-label^="Goal agent harness, model and thinking"]',
        ) ?? document,
      ),
    ).toBe("Pi › anthropic/claude-opus-5 › Default");
    expect(text()).toContain("Goal agent");
    expect(text()).toContain("Reset to built-in defaults");
    expect(text(document.querySelector(".titlebar") ?? document)).toContain(
      "Goal defaults",
    );
    // Defaults are copied into new goals, so no change "applies to the next submission"
    // here (A15 S1 against S2; F6b-2 review 1, n12).
    expect(
      text(document.querySelector("[data-part='triage-note']") ?? document),
    ).toBe(
      "Every positive is checked before it counts. Both run inside the worker's submission, each in a fresh session. By default both use the highest Haiku model available, else the highest GLM Flash, else the first model of your first instance.",
    );

    click(button("Add challenger"));
    await settle();
    await fillBrief(1, "Race two checkouts with one coupon.");
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalDefaults");
    const draft = sent?.args[2] as { version: number; settings: GoalSettings };
    expect(draft.version).toBe(7);
    expect(draft.settings.plannerChain.length).toBe(2);
  });

  test("the Butler row is a goal default too: shown as stored, on its own pill, and saved with the defaults (surface tree ST3b-1)", async () => {
    const { app, fake } = await open([COUPON]);
    fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 4,
          settings: {
            ...builtInGoalSettings(),
            butler: {
              definitionId: "butler",
              pill: { harness: "claude-code", model: null, thinking: null },
            },
          },
        }),
      );
    app.openTargetSettings();
    await settle();
    const field = document.querySelector<HTMLElement>('[data-field="butler"]');
    expect(
      field?.querySelector(".worker-definition")?.getAttribute("aria-label"),
    ).toBe("Butler definition: butler");
    expect(
      text(
        field?.querySelector(
          'button[aria-label^="Butler harness, model and thinking"]',
        ) ?? document,
      ),
    ).toBe("Claude Code › claude-sonnet-5 › Default");
    // Its own pill, so it does not say it follows the main agent's.
    expect(field?.querySelector('[data-butler="follows"]')).toBeNull();
    click(button("Use the main agent's", field ?? document));
    await settle();
    expect(
      text(field?.querySelector('[data-butler="follows"]') ?? document),
    ).toBe("Same as the main agent");
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalDefaults");
    const draft = sent?.args[2] as { version: number; settings: GoalSettings };
    expect(draft.version).toBe(4);
    expect(draft.settings.butler).toEqual({
      definitionId: "butler",
      pill: { harness: null, model: null, thinking: null },
    });
  });

  test("the two compaction settings are goal defaults too: shown as stored, saved with the defaults (findings loop PC)", async () => {
    const { app, fake } = await open([COUPON]);
    fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 4,
          settings: {
            ...builtInGoalSettings(),
            compaction: { resendState: false, handOffAfter: 3 },
          },
        }),
      );
    app.openTargetSettings();
    await settle();
    const resend = document.querySelector<HTMLInputElement>(
      "#settings-compaction-resend",
    );
    const handOff = document.querySelector<HTMLInputElement>(
      "#settings-compaction-hand-off",
    );
    if (resend === null || handOff === null) throw new Error("no rows");
    expect(resend.checked).toBe(false);
    expect(handOff.value).toBe("3");
    resend.click();
    handOff.value = "7";
    handOff.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Save"));
    await settle();
    const sent = fake.calls.find((call) => call.method === "saveGoalDefaults");
    const draft = sent?.args[2] as { version: number; settings: GoalSettings };
    expect(draft.version).toBe(4);
    expect(draft.settings.compaction).toEqual({
      resendState: true,
      handOffAfter: 7,
    });
  });

  test("target defaults that still carry the retired Workers' observations key open with no row for it (Follow-ups E)", async () => {
    const { app, fake } = await open([COUPON]);
    fake.onGoalDefaults = (_b, targetId) =>
      ok(
        goalDefaultsView({
          targetId,
          version: 4,
          settings: {
            ...builtInGoalSettings(),
            workerObservations: "pulled",
          } as GoalSettings,
        }),
      );
    app.openTargetSettings();
    await settle();
    expect(
      document.querySelector('[name="settings-worker-observations"]'),
    ).toBeNull();
  });

  test("Run at most (whole target) is set on its own, beside the defaults: shown, saved, and said on a goal's Settings tab (goal port W1)", async () => {
    const { app, fake } = await open([COUPON]);
    app.openTargetSettings();
    await settle();
    const input = document.getElementById(
      "target-max-concurrent",
    ) as HTMLInputElement | null;
    expect(input?.value).toBe("1");
    expect(text()).toContain("Run at most (whole target)");
    // Not under the banner about what is copied into each new goal: it is not copied
    // (goal port D1, W1 review N1).
    const page = text();
    expect(page.indexOf("Run at most (whole target)")).toBeLessThan(
      page.indexOf("Copied into each new goal when it is created."),
    );
    expect(page).toContain("The target's own setting: not copied into goals.");
    const saveCap = () => button("Save cap") as HTMLButtonElement;
    expect(saveCap().disabled).toBe(true);
    if (input === null) throw new Error("no cap input");
    input.value = "2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(saveCap().disabled).toBe(false);
    click(button("Save cap"));
    await settle();
    const sent = fake.calls.find(
      (call) => call.method === "saveTargetRunLimit",
    );
    expect(sent?.args.slice(1)).toEqual(["acme-corp", 2]);
    expect(text()).toContain(
      "Saved: at most 2 at once across this target's goals.",
    );
    // Not a goal setting: the defaults record was not saved with it.
    expect(fake.calls.some((call) => call.method === "saveGoalDefaults")).toBe(
      false,
    );
  });

  test("a refused cap says why, by the field", async () => {
    const { app, fake } = await open([COUPON]);
    fake.onSaveTargetRunLimit = () =>
      refused(
        new GoalSettingsInvalid({
          record: "target",
          problems: [],
          detail: "Run at most (whole target) is a whole number from 1 to 20.",
        }),
      );
    app.openTargetSettings();
    await settle();
    const input = document.getElementById(
      "target-max-concurrent",
    ) as HTMLInputElement | null;
    if (input === null) throw new Error("no cap input");
    input.value = "3";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    click(button("Save cap"));
    await settle();
    expect(
      text(document.querySelector(".limit-line.refused") ?? document.body),
    ).toBe("Run at most (whole target) is a whole number from 1 to 20.");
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
                definitionId: "reviewer-old",
              },
              ...settings.plannerChain.slice(1),
            ],
          },
        }),
      );
    app.openTargetSettings();
    await settle();
    expect(text()).toContain(
      "The planner chain names an agent definition this server no longer has: 'reviewer-old'",
    );
  });
});
