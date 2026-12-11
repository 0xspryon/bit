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
      "● Claimed Can one account list another's invoices? 3 min",
      "○ Open Which account wins when the header and the token disagree? 9 min",
      "− Completed · Negative Can an export be guessed? 2 h",
    ]);
    // H1's plain mark and word, not a pill (fix 1, H1 nit).
    expect(document.querySelector(".recent .chip")).toBeNull();
    // Each link names its intent, so a new tab lands on it (fix 1, L7).
    expect(rows[0]?.getAttribute("href")).toBe(
      "/t/acme-corp/goals/goal_1/intents?intent=i-claimed",
    );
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

  test("an intent whose worker is parked reads Parked with who has the report, a pause for a mark and no running pulse; a running one still reads Claimed (findings loop F6c)", async () => {
    const parked = (withWhom: "reviewer" | "operator", wakeDue = false) => ({
      attemptId: "att-1",
      reportId: "rpt-1",
      with: withWhom,
      wakeDue,
      since: NOW,
    });
    await openOverview(() => [
      intentView({
        intentId: "i-1",
        status: "claimed",
        statusChangedAt: NOW,
        parked: parked("reviewer"),
      }),
      intentView({
        intentId: "i-2",
        status: "claimed",
        statusChangedAt: NOW - 1,
        parked: parked("operator"),
      }),
      intentView({
        intentId: "i-3",
        status: "claimed",
        statusChangedAt: NOW - 2,
        parked: parked("reviewer", true),
      }),
      intentView({
        intentId: "i-4",
        status: "claimed",
        statusChangedAt: NOW - 3,
      }),
    ]);
    const rows = [...document.querySelectorAll(".recent .change .status")];
    expect(rows.map((row) => text(row))).toEqual([
      "‖ Parked · report with the reviewer",
      "‖ Parked · report with you",
      "‖ Parked · verdict in",
      "● Claimed",
    ]);
    expect(
      rows.map((row) => row.querySelector(".pulse") !== null).join(","),
    ).toBe("false,false,false,true");
    expect(rows.map((row) => row.getAttribute("data-parked")).join(",")).toBe(
      "reviewer,operator,reviewer,",
    );
  });

  test("All intents puts focus on the Intents tab's first row, never the page (fix 1, L6)", async () => {
    const { app } = await openOverview(() => [
      intentView({ intentId: "i-1", status: "open", statusChangedAt: NOW }),
    ]);
    click(document.querySelector<HTMLElement>(".recent .all") ?? document.body);
    await settle();
    await settle();
    expect(app.openGoalTab).toBe("intents");
    expect(
      document.activeElement?.closest("tr")?.getAttribute("data-intent"),
    ).toBe("i-1");
  });

  test("with no intent, All intents puts focus on the Intents heading (fix 1, L6)", async () => {
    await openOverview(() => []);
    click(document.querySelector<HTMLElement>(".recent .all") ?? document.body);
    await settle();
    await settle();
    expect(document.activeElement?.id).toBe("intents-heading");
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
