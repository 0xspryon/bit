/**
 * `notRunnableBecause`'s sentence for an intent under a paused goal: a goal that has never
 * run is started, not resumed (bug-forge A fix 1, L1).
 */
import { describe, expect, test } from "bun:test";

import { notRunnableBecause } from "../src/lib/goalFormat";

const open = { status: "open", claimedByAttemptId: null } as const;

describe("notRunnableBecause on a paused goal", () => {
  test("a goal that never ran says start it", () => {
    expect(notRunnableBecause(open, "paused", true)).toBe(
      "This goal has not started, and nothing runs under it until you start it.",
    );
  });

  test("a goal that ran and was paused says resume it", () => {
    expect(notRunnableBecause(open, "paused", false)).toBe(
      "This goal is paused, and nothing new runs under it until it is resumed.",
    );
    expect(notRunnableBecause(open, "paused")).toBe(
      "This goal is paused, and nothing new runs under it until it is resumed.",
    );
  });

  test("a running goal's open intent can run", () => {
    expect(notRunnableBecause(open, "running", false)).toBeNull();
  });
});
