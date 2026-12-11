/**
 * Overview's At a glance (goal-loop slice 5b): the one derivation, `goalGlance`, over the
 * intents exactly as the Intents tab reads them.
 */
import { describe, expect, test } from "bun:test";

import { GLANCE_STATUSES, goalGlance } from "@bit/contracts";

import { intentView } from "./fakeServer";

const AT = 1_790_000_000_000;

describe("goalGlance", () => {
  test("a count for every status today, zeros included; attempts and observations added up", () => {
    const glance = goalGlance("goal_1", [
      intentView({ intentId: "a", status: "open", statusChangedAt: AT }),
      intentView({ intentId: "b", status: "open", statusChangedAt: AT + 3 }),
      intentView({
        intentId: "c",
        status: "completed_negative",
        attempts: 2,
        statusChangedAt: AT + 1,
        attemptList: [
          {
            attemptId: "att-1",
            number: 1,
            status: "succeeded",
            chainIndex: 0,
            pill: { harness: null, model: null, thinking: null },
            definitionId: "worker",
            harnessSessionId: null,
            startedAt: AT,
            endedAt: AT + 1,
            result: "negative",
            observationCount: 3,
            conditions: "",
            handoff: null,
            stop: null,
            failure: null,
            resumedFrom: null,
            startRefusal: null,
            steers: [],
            goalMessages: [],
            criticalRequests: [],
          },
        ],
      }),
      intentView({
        intentId: "d",
        status: "rejected",
        statusChangedAt: AT + 2,
      }),
    ]);
    expect(Object.keys(glance.counts)).toEqual([...GLANCE_STATUSES]);
    expect(glance.counts).toEqual({
      proposed: 0,
      open: 2,
      claimed: 0,
      completed_positive: 0,
      completed_inconclusive: 0,
      completed_negative: 1,
      closed_by_planner: 0,
      rejected: 1,
    });
    expect(glance.attempts).toBe(2);
    expect(glance.observations).toBe(3);
    // Newest change first.
    expect(glance.recent.map((change) => change.intentId)).toEqual([
      "b",
      "d",
      "c",
      "a",
    ]);
    expect(glance.recent[0]).toEqual({
      intentId: "b",
      question: "Does the limiter reset on a new window?",
      status: "open",
      changedAt: AT + 3,
    });
  });

  test("Recent intent changes holds the last five", () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      intentView({
        intentId: `i-${String(index)}`,
        statusChangedAt: AT + index,
      }),
    );
    expect(
      goalGlance("goal_1", many).recent.map((each) => each.intentId),
    ).toEqual(["i-7", "i-6", "i-5", "i-4", "i-3"]);
  });

  test("a change carries that its worker is parked, and says nothing of it otherwise (findings loop F6c)", () => {
    const parked = {
      attemptId: "att-1",
      reportId: "rpt-1",
      with: "reviewer" as const,
      wakeDue: false,
      since: AT,
    };
    const recent = goalGlance("goal_1", [
      intentView({ intentId: "i-parked", status: "claimed", parked }),
      intentView({ intentId: "i-running", status: "claimed" }),
    ]).recent;
    expect(recent.find((each) => each.intentId === "i-parked")?.parked).toEqual(
      parked,
    );
    expect(
      "parked" in (recent.find((each) => each.intentId === "i-running") ?? {}),
    ).toBe(false);
  });
});
