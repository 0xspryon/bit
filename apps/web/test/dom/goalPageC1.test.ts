/**
 * The goal page rebuilt to A9 (bug-forge C1): the Intents tab's toolbar, status filter
 * dropdown, search and pagination (H4), a deep link onto a later page, and the shell with no
 * "Live · N records" bar under it.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentStatus, IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

/** `count` open intents, numbered from 1, and any extra ones after them. */
/** Finished ones, newest ending first: the group that has pages (round intentgroups). */
const many = (count: number, extra: readonly IntentView[] = []) => [
  ...Array.from({ length: count }, (_, index) =>
    intentView({
      intentId: `i-${String(index + 1)}`,
      question: `Question number ${String(index + 1)}?`,
      status: "completed_positive",
      completedAt: AT - index,
    }),
  ),
  ...extra,
];

const openIntents = async (
  intents: readonly IntentView[],
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    counts: { ...goalView().counts, intents: intents.length },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [...intents] });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "intents");
  app.intentsFinishedOpen = true;
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

const rows = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("tr[data-intent]")].map(
    (row) => row.dataset.intent ?? "",
  );
const range = (): string => text(document.querySelector(".footer .range"));

/** Opens a toolbar or footer dropdown and picks an entry by its label. */
const pick = async (triggerClass: string, label: string): Promise<void> => {
  const trigger = document.querySelector<HTMLElement>(`.${triggerClass}`);
  if (trigger === null) throw new Error(`no ${triggerClass}`);
  click(trigger);
  await settle();
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  ].find((each) => text(each.querySelector(".label")) === label);
  if (item === undefined) throw new Error(`no ${label}`);
  click(item);
  await settle();
};

describe("the pages of Finished (A9 H4's footer)", () => {
  test("25 rows a page, the range said, Next and a page number move it", async () => {
    await openIntents(many(30));
    expect(rows()).toHaveLength(25);
    expect(rows()[0]).toBe("i-1");
    expect(range()).toBe("1–25 of 30");
    const next = document.querySelector<HTMLButtonElement>(
      '[aria-label="Next page"]',
    );
    expect(next?.disabled).toBe(false);
    click(next ?? document.body);
    await settle();
    expect(rows()).toEqual(["i-26", "i-27", "i-28", "i-29", "i-30"]);
    expect(range()).toBe("26–30 of 30");
    expect(
      document.querySelector<HTMLButtonElement>('[aria-label="Next page"]')
        ?.disabled,
    ).toBe(true);
    click(document.querySelector('[aria-label="Page 1"]') ?? document.body);
    await settle();
    expect(range()).toBe("1–25 of 30");
    expect(
      document
        .querySelector('[aria-label="Page 1"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
  });

  test("Rows per page offers 25, 50 and 100, and a bigger page shows them all", async () => {
    await openIntents(many(30));
    click(document.querySelector(".page-size") ?? document.body);
    await settle();
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[role="menuitemradio"] .label',
        ),
      ].map((each) => text(each)),
    ).toEqual(["25", "50", "100"]);
    click(document.querySelector(".page-size") ?? document.body);
    await settle();
    await pick("page-size", "50");
    expect(rows()).toHaveLength(30);
    expect(range()).toBe("1–30 of 30");
  });
});

describe("the status filter is the design's dropdown (A9 H4)", () => {
  const mixed = (): IntentView[] => {
    const statuses: readonly IntentStatus[] = [
      "proposed",
      "open",
      "claimed",
      "completed_positive",
      "completed_inconclusive",
      "completed_negative",
      "closed_by_planner",
      "rejected",
    ];
    return statuses.map((status, index) =>
      intentView({
        intentId: `s-${status}`,
        status,
        question: `A ${status} intent?`,
        createdAt: AT + index,
        ...(status === "claimed" ? { claimedByAttemptId: "att-9" } : {}),
        ...(status === "rejected"
          ? { rejection: { reason: "No.", at: AT } }
          : {}),
      }),
    );
  };

  test("All statuses, a rule, then every status built here — no quota status", async () => {
    await openIntents(mixed());
    const trigger = document.querySelector(".status-filter");
    expect(text(trigger)).toBe("Status: All statuses");
    expect(trigger?.tagName).toBe("BUTTON");
    expect(document.querySelector("select")).toBeNull();
    click(trigger ?? document.body);
    await settle();
    const menu = document.querySelector('[role="menu"]');
    expect(
      [...(menu?.querySelectorAll(".label") ?? [])].map((each) => text(each)),
    ).toEqual([
      "All statuses",
      "Proposed",
      "Open",
      "Claimed",
      "Positive",
      "Inconclusive",
      "Negative",
      "Closed by planner",
      "Rejected",
    ]);
    expect(text(menu)).not.toContain("quota");
    // The rule sits under All statuses, and All statuses is the checked one.
    expect(menu?.children[1]?.getAttribute("role")).toBe("separator");
    expect(
      menu?.querySelector('[aria-checked="true"] .label')?.textContent?.trim(),
    ).toBe("All statuses");
  });

  test("picking a status leaves only its rows, names it on the button, and starts at page 1", async () => {
    const { app } = await openIntents([
      ...many(26),
      ...mixed().filter((each) => each.status !== "open"),
    ]);
    click(document.querySelector('[aria-label="Next page"]') ?? document.body);
    await settle();
    await pick("status-filter", "Rejected");
    expect(app.intentStatusFilter).toBe("rejected");
    expect(rows()).toEqual(["s-rejected"]);
    expect(text(document.querySelector(".status-filter"))).toBe(
      "Status: Rejected",
    );
    await pick("status-filter", "All statuses");
    expect(range()).toBe("1–25 of 31");
    // A proposal and a claimed one stand above them, on no page.
    expect(rows()).toHaveLength(2 + 25);
  });

  test("search narrows the rows by question and starts at page 1", async () => {
    await openIntents(many(30));
    click(document.querySelector('[aria-label="Next page"]') ?? document.body);
    await settle();
    const field = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (field === null) throw new Error("no search");
    field.value = "number 2";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    // "number 2", "number 20"…"number 29".
    expect(rows()).toHaveLength(11);
    expect(text(document.querySelector(".matches"))).toBe("11 of 30 intents");
  });
});

describe("a link to an intent on a later page (bug-forge 7 after C1)", () => {
  test("the page that holds its row is shown, the row open and focused", async () => {
    const { app } = await openIntents(many(40));
    app.showIntent("i-33");
    for (let index = 0; index < 4; index += 1) await settle();
    expect(range()).toBe("26–40 of 40");
    expect(app.intentExpanded).toBe("i-33");
    expect(
      document.activeElement?.closest("tr")?.getAttribute("data-intent"),
    ).toBe("i-33");
  });
});

describe("the goal page's frame (A9 H1)", () => {
  test("no Live · N records bar under the page, and the content is not a narrow column", async () => {
    await openIntents(many(3));
    const body = text();
    expect(body).not.toMatch(/\d+ records?/);
    expect(body).not.toContain("Expand");
    expect(document.querySelector(".goal-page .narrow")).toBeNull();
    // The tab bar carries the intent count.
    expect(text(document.querySelector("#goal-tab-intents .count"))).toBe("3");
  });

  test("New intent sits in the toolbar, at the right of search and the filter", async () => {
    await openIntents(many(1));
    const toolbar = document.querySelector(".intents .toolbar");
    const children = [...(toolbar?.children ?? [])].map((each) =>
      each.tagName === "BUTTON" ? text(each) : each.className.split(" ")[0],
    );
    expect(children[0]).toBe("search");
    expect(children.at(-1)).toBe("New intent");
  });
});

describe("a row's dimension reads as its words (bug-forge C1 fix 1, L5)", () => {
  test("the untested dimension it addresses is the worker's sentence, its address on hover", async () => {
    const address = "obs_000005_att_1#u2";
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "i-dim",
            question: "Does the admin page accept an account from the body?",
            anchoredTo: ["obs_000005_att_1"],
            addressesDimension: address,
          }),
        ],
      });
    fake.onGoalObservations = () =>
      ok({
        observations: [
          {
            observationId: "obs_000005_att_1",
            intentId: "i-other",
            testedClaim: "The summary route checks the account.",
            resultLine: null,
            outcome: "negative",
            untestedDimensions: [
              { address: "obs_000005_att_1#u1", text: "rate limits" },
              { address, text: "access rules" },
            ],
            attemptId: "att_1",
            assets: [],
          },
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "intents");
    app.intentsFinishedOpen = true;
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    await settle();
    const anchor = document.querySelector('tr[data-intent="i-dim"] .anchor');
    expect(text(anchor)).toBe("obs_000005 · access rules");
    expect(anchor?.querySelector(".dimension")?.getAttribute("title")).toBe(
      address,
    );
  });
});

describe("a question's node is shown with it (fun, R1-L7)", () => {
  test("a row's dimension names the node it is about, and so does its choice in the New intent form", async () => {
    const address = "obs_000005_att_1#u2";
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "i-dim",
            question: "Does the admin page accept an account from the body?",
            anchoredTo: ["obs_000005_att_1"],
            addressesDimension: address,
          }),
        ],
      });
    fake.onGoalObservations = () =>
      ok({
        observations: [
          {
            observationId: "obs_000005_att_1",
            intentId: "i-other",
            testedClaim: "The summary route checks the account.",
            resultLine: null,
            outcome: "negative",
            untestedDimensions: [
              { address: "obs_000005_att_1#u1", text: "rate limits" },
              {
                address,
                text: "access rules",
                about: "GET app.acme.test:443/admin body: account",
              },
            ],
            attemptId: "att_1",
            assets: [],
          },
        ],
      });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "intents");
    app.intentsFinishedOpen = true;
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    await settle();
    const anchor = document.querySelector('tr[data-intent="i-dim"] .anchor');
    expect(text(anchor)).toBe(
      "obs_000005 · access rules · about GET app.acme.test:443/admin body: account",
    );
    // A question of real length leaves the row's line no room for its node, so the expanded
    // intent says both in full (fun, R1-L7, found in the live UI check).
    app.intentExpanded = "i-dim";
    await settle();
    await settle();
    expect(
      text(
        document.querySelector("#intent-details-i-dim [data-intent-question]"),
      ),
    ).toBe(
      "Answers access rules about GET app.acme.test:443/admin body: account",
    );
    app.intentExpanded = "";
    await settle();
    app.openIntentForm();
    await settle();
    const options = [
      ...document.querySelectorAll("#intent-dimension option"),
    ].map((option) => text(option));
    expect(options.join(" | ")).toBe(
      "None in particular | rate limits | access rules — about GET app.acme.test:443/admin body: account",
    );
  });
});
