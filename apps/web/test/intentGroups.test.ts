/** The Intents tab's four groups (round intentgroups, A22), without a DOM. */
import { describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

import {
  finishedResults,
  groupIntents,
  intentGroupLabel,
  intentGroupOf,
} from "../src/lib/intentGroups";
import {
  goalListOrder,
  needsYouLine,
  needsYouParts,
} from "../src/lib/goalFormat";
import { AT, goalNeeds, goalView, intentView } from "./fakeServer";

const need = (
  kind: NonNullable<IntentView["needsYou"]>[number]["kind"],
  since: number,
) => ({ kind, subjectId: "x", since });

describe("which group an intent is in", () => {
  test("what needs you wins over every status", () => {
    for (const status of ["proposed", "open", "claimed"] as const)
      expect(
        intentGroupOf(
          intentView({ status, needsYou: [need("triage_pending", AT)] }),
        ),
      ).toBe("needs_you");
  });

  test("claimed runs; so does an open one bit still checks a positive or a report of", () => {
    expect(intentGroupOf(intentView({ status: "claimed" }))).toBe("running");
    const open = intentView({ status: "open" });
    expect(intentGroupOf(open)).toBe("up_next");
    expect(
      intentGroupOf({
        ...open,
        triagePending: [{} as NonNullable<IntentView["triagePending"]>[number]],
      }),
    ).toBe("running");
    const report = (state: string) =>
      intentGroupOf({
        ...open,
        reports: [
          { state } as unknown as NonNullable<IntentView["reports"]>[number],
        ],
      });
    expect(["received", "triaging", "reviewing"].map(report)).toEqual([
      "running",
      "running",
      "running",
    ]);
    expect(["accepted", "returned"].map(report)).toEqual([
      "up_next",
      "up_next",
    ]);
  });

  test("a proposal nobody is asked about, on an ended goal, was not run", () => {
    expect(intentGroupOf(intentView({ status: "proposed" }))).toBe("up_next");
    expect(intentGroupLabel("up_next", true)).toBe("Not run");
    expect(intentGroupLabel("up_next", false)).toBe("Up next");
  });
});

describe("the order in each group", () => {
  const intents = [
    intentView({
      intentId: "new-wait",
      status: "proposed",
      needsYou: [need("approval", AT + 9)],
    }),
    intentView({
      intentId: "old-wait",
      status: "open",
      needsYou: [need("triage_pending", AT + 1)],
    }),
    intentView({ intentId: "no-place", status: "open" }),
    intentView({ intentId: "third", status: "open", runsNext: 3 }),
    intentView({ intentId: "first", status: "open", runsNext: 1 }),
    intentView({
      intentId: "done-old",
      status: "completed_negative",
      completedAt: AT + 1,
    }),
    intentView({
      intentId: "declined-new",
      status: "rejected",
      completedAt: null,
      statusChangedAt: AT + 5,
    }),
  ];
  const ids = (rows: readonly IntentView[]) =>
    rows.map((each) => each.intentId).join(" ");

  test("longest wait first; by place, those without one after; newest ending first", () => {
    const groups = groupIntents(intents);
    expect(ids(groups.needs_you)).toBe("old-wait new-wait");
    expect(ids(groups.up_next)).toBe("first third no-place");
    expect(ids(groups.finished)).toBe("declined-new done-old");
  });

  test("a row just decided keeps its group and its place in it", () => {
    const decided = intents.map((each) =>
      each.intentId === "old-wait"
        ? intentView({ intentId: "old-wait", status: "rejected" })
        : each,
    );
    const groups = groupIntents(decided, {
      intentId: "old-wait",
      group: "needs_you",
      since: AT + 1,
    });
    expect(ids(groups.needs_you)).toBe("old-wait new-wait");
    expect(ids(groups.finished)).not.toContain("old-wait");
  });
});

test("Finished counts by stored status: Declined and Rejected apart, none at zero", () => {
  const rejected = (from: "proposed" | "open") =>
    intentView({
      status: "rejected",
      rejection: { reason: "No.", from } as unknown as IntentView["rejection"],
    });
  const results = finishedResults([
    intentView({ status: "completed_positive", kind: "finding" }),
    intentView({ status: "completed_positive" }),
    rejected("proposed"),
    rejected("open"),
    rejected("open"),
  ]).map((each) => `${each.label} ${String(each.count)}`);
  expect(results).toEqual(["Positive 2", "Declined 1", "Rejected 2"]);
});

describe("a goal's line", () => {
  test("says how many things wait, and what they are when asked", () => {
    const goal = goalView({
      attention: goalNeeds({ approval: 2, critical_action: 1 }, 2),
    });
    expect(needsYouLine(goal)).toBe("Needs you · 3");
    expect(needsYouParts(goal)).toBe(
      "2 intents to approve or decline · 1 critical action",
    );
    expect(needsYouParts(goal, ["critical_action"])).toBe("1 critical action");
  });

  test("an ended goal's side-quest can only be declined", () => {
    expect(
      needsYouParts(
        goalView({
          status: "ended",
          attention: goalNeeds({ side_quest: 2 }, 2),
        }),
      ),
    ).toBe("2 side-quests to decline");
  });

  test("the Goals list: pinned, then those that need you, then as before", () => {
    const goals = [
      goalView({ goalId: "recent", updatedAt: AT + 9 }),
      goalView({
        goalId: "ended-needs",
        status: "ended",
        updatedAt: AT,
        attention: goalNeeds({ triage_pending: 1 }, 1),
      }),
      goalView({ goalId: "pinned", pinned: true, updatedAt: AT }),
      goalView({ goalId: "ended", status: "ended", updatedAt: AT + 20 }),
    ];
    expect([...goals].sort(goalListOrder).map((each) => each.goalId)).toEqual([
      "pinned",
      "ended-needs",
      "recent",
      "ended",
    ]);
  });
});
