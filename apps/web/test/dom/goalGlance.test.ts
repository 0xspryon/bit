/**
 * Overview's At a glance and Recent intent changes (goal-loop slice 5b, A9 H1), drawn: a box
 * per status (zeros dimmed, never hidden), the totals, the recent changes linking to the
 * intent on the Intents tab, and a live update when the Intents list is read again.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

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

const NOW = Date.now();

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const openOverview = async (intents: () => readonly IntentView[]) => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", status: "running" });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [...intents()] });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "overview");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app, fake };
};

const boxes = (): string =>
  [...document.querySelectorAll(".glance .box")]
    .map(
      (box) => `${text(box)}${box.classList.contains("zero") ? " (dim)" : ""}`,
    )
    .join(" | ");

describe("Overview's At a glance (H1)", () => {
  test("a box per status in H1's order, zeros dimmed; totals; recent changes newest first", async () => {
    await openOverview(() => [
      intentView({
        intentId: "i-open",
        question: "Which account wins when the header and the token disagree?",
        status: "open",
        attempts: 2,
        statusChangedAt: NOW - 9 * 60_000,
      }),
      intentView({
        intentId: "i-claimed",
        question: "Can one account list another's invoices?",
        status: "claimed",
        attempts: 1,
        statusChangedAt: NOW - 3 * 60_000,
      }),
      intentView({
        intentId: "i-neg",
        question: "Can an export be guessed?",
        status: "completed_negative",
        statusChangedAt: NOW - 2 * 3_600_000,
      }),
    ]);
    expect(boxes()).toBe(
      [
        "0 Proposed (dim)",
        "1 Open",
        "1 Claimed",
        "0 Positive (dim)",
        "0 Inconclusive (dim)",
        "1 Negative",
        "0 Closed by planner (dim)",
        "0 Rejected (dim)",
      ].join(" | "),
    );
    expect(text(document.querySelector(".glance .totals"))).toBe(
      "3 attempts 0 observations",
    );
    // Neither of what does not exist yet.
    expect(text(document.querySelector(".glance"))).not.toContain("quota");
    expect(text(document.querySelector(".glance"))).not.toContain("finding");
    const rows = [...document.querySelectorAll(".recent .change")];
    expect(rows.map((row) => text(row))).toEqual([
      "Claimed Can one account list another's invoices? 3 min",
      "Open Which account wins when the header and the token disagree? 9 min",
      "− Completed · Negative Can an export be guessed? 2 h",
    ]);
    // The exact time is the relative time's title.
    expect(rows[0]?.querySelector("time")?.getAttribute("title")).not.toBe("");
    expect(text(document.querySelector(".recent .all"))).toBe("All intents");
  });

  test("a recent change opens that intent on the Intents tab, details open", async () => {
    const { app } = await openOverview(() => [
      intentView({ intentId: "i-1", status: "open", statusChangedAt: NOW }),
    ]);
    app.intentStatusFilter = "rejected";
    click(
      document.querySelector<HTMLElement>(".recent .change") ?? document.body,
    );
    await settle();
    expect(app.openGoalTab).toBe("intents");
    expect(app.intentStatusFilter as string).toBe("all");
    expect(app.intentExpanded).toBe("i-1");
  });

  test("it follows the Intents list live: a re-read after a feed frame moves the counts", async () => {
    let intents: readonly IntentView[] = [
      intentView({
        intentId: "i-1",
        status: "open",
        statusChangedAt: NOW - 60_000,
      }),
    ];
    const { app } = await openOverview(() => intents);
    expect(boxes()).toContain("1 Open");
    intents = [
      intentView({
        intentId: "i-1",
        status: "completed_positive",
        attempts: 1,
        statusChangedAt: NOW,
      }),
    ];
    // What the live feed's intent frames do (`#refreshIntentsFor`): the list is read again.
    await app.loadIntents("goal_1");
    await settle();
    expect(boxes()).toContain("0 Open (dim)");
    expect(boxes()).toContain("1 Positive");
    expect(text(document.querySelector(".recent .change"))).toContain(
      "Completed · Positive",
    );
  });
});
