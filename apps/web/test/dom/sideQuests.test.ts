/**
 * Side-quests on the Intents tab (findings loop F8b), drawn: the side-quest mark on the row
 * with the planner's why, the proposal's Decline… (the one closing word of a proposal), the
 * decline dialog, the Declined status, the widen-definition hint on an approved one, an
 * ended goal's proposal left to the operator to decline, and — fix 1, RV-M2 — the side-quests
 * waiting named in Needs your attention and counted on the Intents tab.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  SIDE_QUEST_WIDEN_HINT,
  type GoalView,
  type IntentView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { attentionLine } from "../../src/lib/goalFormat";
import { promotedChip } from "../../src/lib/plannerView.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;
const WHY =
  "Coupons are the other goal's objective, but reuse looked exploitable here.";

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

const sideQuest = (over: Partial<IntentView> = {}): IntentView =>
  intentView({
    intentId: "i-sq",
    status: "proposed",
    question: "Can a coupon be redeemed twice from two tabs?",
    promotion: {
      roundId: "rnd-1",
      draftId: null,
      note: null,
      approvalReason: WHY,
      approvalBy: "side_quest",
    },
    ...over,
  });

const openIntents = async (
  intents: readonly IntentView[],
  status: "running" | "ended" = "running",
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", status });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () => ok({ intents: [...intents] });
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

const row = (intentId: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(
    `tr[data-intent="${intentId}"]`,
  );
  if (found === null) throw new Error(`no row ${intentId}`);
  return found;
};

const menuEntries = async (intentId: string): Promise<string[]> => {
  const trigger = row(intentId).querySelector<HTMLElement>(".row-menu");
  if (trigger === null) return [];
  click(trigger);
  await settle();
  const entries = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].map((each) => (each.textContent ?? "").trim());
  press("Escape");
  await settle();
  return entries;
};

const expand = async (intentId: string): Promise<void> => {
  click(
    row(intentId).querySelector<HTMLElement>("button.expand") ?? document.body,
  );
  await settle();
};

describe("a proposed side-quest", () => {
  test("its row carries the side-quest mark with the planner's why, and its menu Declines it", async () => {
    await openIntents([sideQuest()]);
    const chip = row("i-sq").querySelector<HTMLElement>("[data-side-quest]");
    expect(chip?.textContent?.trim()).toBe("side-quest");
    expect(chip?.getAttribute("title")).toBe(
      `Proposed by the planner as outside this goal's objective: ${WHY}`,
    );
    expect(text(row("i-sq"))).toContain("Proposed");
    expect(await menuEntries("i-sq")).toEqual([
      "Approve",
      "Decline…",
      "Suggest a worker…",
    ]);
  });

  test("its details say it is a side-quest waiting for approval, with the why", async () => {
    await openIntents([sideQuest()]);
    await expand("i-sq");
    const box = document.querySelector<HTMLElement>("[data-side-quest-box]");
    expect(text(box)).toContain("Side-quest · waiting for your approval");
    expect(text(box)).toContain(WHY);
    expect(document.querySelector("[data-side-quest-widen]")).toBeNull();
  });

  test("Decline… opens the decline dialog with the why, and sends the reason", async () => {
    const { fake } = await openIntents([sideQuest()]);
    fake.onRejectIntent = (_baseUrl, _targetId, intentId, draft) =>
      ok(
        sideQuest({
          intentId,
          status: "rejected",
          rejection: { reason: draft.reason, at: AT + 1, from: "proposed" },
        }),
      );
    click(row("i-sq").querySelector<HTMLElement>(".row-menu") ?? document.body);
    await settle();
    click(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (each) => text(each) === "Decline…",
      ) ?? document.body,
    );
    await settle();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(text(dialog)).toContain("Decline this proposal?");
    expect(
      text(dialog?.querySelector("[data-side-quest-why]") ?? null),
    ).toContain(WHY);
    expect(text(dialog)).toContain("it will not propose it again");
    const area = document.getElementById(
      "intent-dialog-text",
    ) as HTMLTextAreaElement | null;
    if (area === null) throw new Error("no reason field");
    area.value = "Coupons belong to the other goal's engagement.";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    (
      document.getElementById("intent-dialog-form") as HTMLFormElement | null
    )?.requestSubmit();
    await settle();
    await settle();
    expect(
      fake.calls.find((call) => call.method === "rejectIntent")?.args[3],
    ).toEqual({ reason: "Coupons belong to the other goal's engagement." });
    expect(text(row("i-sq"))).toContain("Declined");
  });
});

describe("after the operator's answer", () => {
  test("a declined side-quest reads Declined, with the reason in its details", async () => {
    await openIntents([
      sideQuest({
        status: "rejected",
        rejection: {
          reason: "Coupons belong to the other goal's engagement.",
          at: AT,
          from: "proposed",
        },
      }),
      intentView({
        intentId: "i-rej",
        status: "rejected",
        rejection: {
          reason: "Load testing is out of scope.",
          at: AT,
          from: "open",
        },
      }),
    ]);
    expect(text(row("i-sq"))).toContain("Declined");
    expect(text(row("i-rej"))).toContain("Rejected");
    expect(text(row("i-rej"))).not.toContain("Declined");
    await expand("i-sq");
    expect(text(document.body)).toContain(
      "Declined by you · not to be tested · side-quest",
    );
    expect(text(document.body)).toContain(
      "Coupons belong to the other goal's engagement.",
    );
  });

  test("an approved side-quest keeps its mark and carries the widen-definition hint", async () => {
    await openIntents([sideQuest({ status: "open" })]);
    expect(row("i-sq").querySelector("[data-side-quest]")).not.toBeNull();
    await expand("i-sq");
    expect(text(document.querySelector("[data-side-quest-widen]"))).toBe(
      SIDE_QUEST_WIDEN_HINT,
    );
  });

  test("an ended goal's pending side-quest is still the operator's to decline, and only that", async () => {
    await openIntents(
      [sideQuest(), intentView({ intentId: "i-open" })],
      "ended",
    );
    expect(await menuEntries("i-sq")).toEqual(["Decline…"]);
    expect(row("i-open").querySelector(".row-menu")).toBeNull();
  });
});

describe("Needs your attention (F8b fix 1, RV-M2)", () => {
  test("the attention line names the side-quests waiting for you, not a proposed count", () => {
    expect(
      attentionLine({ openPlannerQuestions: 0, sideQuestsWaiting: 1 }),
    ).toBe("Needs your attention · 1 side-quest waiting for you");
    expect(
      attentionLine({ openPlannerQuestions: 1, sideQuestsWaiting: 2 }),
    ).toBe("Needs your attention · 1 question · 2 side-quests waiting for you");
  });

  /** The Goals list with one goal, as the server sends it; the text of that goal's row. */
  const goalsListRow = async (goal: GoalView): Promise<string> => {
    const fake = new FakeServer();
    fake.onGoals = () => ok({ goals: [goal] });
    const app = new App(fake, new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget("acme-corp");
    await settle();
    mounted.push(mountInto(Target, { app }));
    await settle();
    await settle();
    const row = document
      .querySelector(`#goal-title-${goal.goalId}`)
      ?.closest("tr");
    // The row must be there: a missing row would say nothing and pass for the wrong reason.
    expect(row).toBeDefined();
    expect(row).not.toBeNull();
    return text(row ?? null);
  };
  const waiting = {
    attention: { needed: true, reasons: ["side_quests" as const] },
    sideQuestsWaiting: 1,
  };

  test("a running goal's row says a side-quest is waiting for you", async () => {
    expect(
      await goalsListRow(
        goalView({ goalId: "g_run", status: "running", ...waiting }),
      ),
    ).toContain("Needs your attention · 1 side-quest waiting for you");
  });

  test("a paused goal's row says so too", async () => {
    expect(
      await goalsListRow(
        goalView({ goalId: "g_pause", status: "paused", ...waiting }),
      ),
    ).toContain("Needs your attention · 1 side-quest waiting for you");
  });

  test("the Goals list counts a declined proposal as declined, apart from a rejected intent (fix 2, RV2-N3)", async () => {
    const base = goalView({ goalId: "g_declined" });
    const row = await goalsListRow({
      ...base,
      intentStatus: { ...base.intentStatus, open: 1, rejected: 2 },
      proposalsDeclined: 1,
    });
    expect(row).toContain("1 open · 1 declined · 1 rejected");
  });

  test("an ended goal's row says its side-quest waits for you to decline (fix 2, RV2-M1)", async () => {
    for (const status of ["ended", "completed_met"] as const) {
      const row = await goalsListRow(
        goalView({ goalId: `g_${status}`, status, ...waiting }),
      );
      expect(row).toContain(status === "ended" ? "Ended" : "Met");
      expect(row).toContain(
        "Needs your attention · 1 side-quest waiting for you to decline",
      );
    }
    expect(
      attentionLine({
        openPlannerQuestions: 0,
        sideQuestsWaiting: 2,
        status: "completed_not_met",
      }),
    ).toBe("Needs your attention · 2 side-quests waiting for you to decline");
    expect(
      attentionLine({
        openPlannerQuestions: 0,
        sideQuestsWaiting: 1,
        status: "paused",
      }),
    ).toBe("Needs your attention · 1 side-quest waiting for you");
  });

  /** The goal's tab strip, the goal at `status` with one side-quest waiting. */
  const goalTabs = async (status: GoalView["status"]) => {
    const fake = new FakeServer();
    const goal = goalView({
      goalId: "goal_1",
      status,
      attention: { needed: true, reasons: ["side_quests"] },
      sideQuestsWaiting: 1,
      counts: { intents: 1, attempts: 0, observations: 0 },
    });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onIntents = () => ok({ intents: [sideQuest()] });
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
    return document.querySelector("#goal-tab-intents");
  };

  test("on the goal, the Intents tab counts the side-quests waiting; the Chat tab has no dot for them", async () => {
    const intentsTab = await goalTabs("running");
    const count = intentsTab?.querySelector(".count.waiting");
    expect(count?.getAttribute("aria-label")).toBe(
      "1 side-quest waiting for you",
    );
    expect(count?.getAttribute("title")).toBe(
      "1 side-quest is waiting for you to approve or decline",
    );
    expect(document.querySelector("#goal-tab-chat .dot")).toBeNull();
  });

  test("an ended goal's Intents tab count offers only decline (fix 2, RV2-N3)", async () => {
    const count = (await goalTabs("completed_met"))?.querySelector(
      ".count.waiting",
    );
    expect(count?.getAttribute("title")).toBe(
      "1 side-quest is waiting for you to decline: the goal has ended, so nothing is run under it",
    );
  });
});

describe("the Planner tab's words (F8b fix 1, RV-L4)", () => {
  test("a side-quest on the round card was proposed, not promoted", () => {
    expect(promotedChip(sideQuest())).toBe(
      "Proposed as a side-quest · waiting for you",
    );
    expect(promotedChip(sideQuest({ status: "open" }))).toBe(
      "Proposed as a side-quest",
    );
    expect(
      promotedChip(
        sideQuest({
          status: "rejected",
          rejection: { reason: "Not ours.", at: AT, from: "proposed" },
        }),
      ),
    ).toBe("Proposed as a side-quest · declined");
    // Withdrawn while it waited (round intentorder), citing nothing; reopened, it is open.
    const withdrawn = {
      closure: {
        roundId: "rnd_4",
        attemptIds: [],
        conditions: "",
        reason: "Attempt 7 answered it.",
        closedAt: AT,
      },
      sideQuest: undefined,
    };
    expect(
      promotedChip(intentView({ ...withdrawn, status: "closed_by_planner" })),
    ).toBe("Closed by planner · withdrawn before it started");
    expect(
      promotedChip(intentView({ ...withdrawn, status: "open" })),
    ).not.toContain("withdrawn");
    // Any other promoted intent keeps its words.
    expect(
      promotedChip(
        sideQuest({
          promotion: {
            roundId: "rnd-1",
            draftId: null,
            note: null,
            approvalReason: "it changes an order",
            approvalBy: "main_agent",
          },
        }),
      ),
    ).toBe("Promoted · needs your approval");
  });
});

describe("the decline dialog's promise (F8b fix 1, RV-L2)", () => {
  test("only a side-quest's decline promises it will not be proposed again", async () => {
    await openIntents([
      intentView({
        intentId: "i-held",
        status: "proposed",
        question: "Does PUT /orders/{id} change another account's order?",
        promotion: {
          roundId: "rnd-1",
          draftId: null,
          note: null,
          approvalReason: "it changes an order",
          approvalBy: "main_agent",
        },
      }),
    ]);
    click(
      row("i-held").querySelector<HTMLElement>(".row-menu") ?? document.body,
    );
    await settle();
    click(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (each) => text(each) === "Decline…",
      ) ?? document.body,
    );
    await settle();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(text(dialog)).toContain("Decline this proposal?");
    expect(text(dialog)).not.toContain("will not propose it again");
  });
});
