/**
 * What a compaction comes to (findings loop PC): the signal read off a narration entry, the
 * step an attempt's count and number give, and how the message is delivered per driver.
 */
import { describe, expect, test } from "bun:test";

import type { HarnessNarration } from "../harness/agentHarness";
import {
  compactionOf,
  COMPACTION_STEER_URGENCY,
  compactionStep,
  HAND_OFF_BOUND,
  handOffDue,
} from "./compactions";

const entry = (detail: HarnessNarration["detail"]): HarnessNarration => ({
  type: "test",
  sequence: undefined,
  at: 1,
  outcome: undefined,
  detail,
});

describe("the one signal", () => {
  test("a live compacted marker carries the compaction; a replayed one, another marker and any other entry carry none", () => {
    expect(
      compactionOf(
        entry({
          _tag: "marker",
          marker: "compacted",
          text: "summary",
          compaction: { id: "c-1", trigger: "auto", idle: true },
        }),
      ),
    ).toEqual({ id: "c-1", trigger: "auto", idle: true });
    // A replay's marker names no compaction: it was recorded when it happened.
    expect(
      compactionOf(
        entry({ _tag: "marker", marker: "compacted", text: "summary" }),
      ),
    ).toBeUndefined();
    // A field that is not a compacted marker's is not read as one.
    expect(
      compactionOf(
        entry({
          _tag: "marker",
          marker: "interrupted",
          text: "",
          compaction: { id: "c-2", trigger: "auto" },
        }),
      ),
    ).toBeUndefined();
    expect(compactionOf(entry({ _tag: "opaque" }))).toBeUndefined();
  });
});

describe("what an attempt's compaction comes to", () => {
  const step = (
    count: number,
    handOffAfter: number | null,
    how: { readonly winding?: boolean; readonly asked?: boolean } = {},
  ) =>
    compactionStep({
      count,
      handOffAfter,
      windingDown: how.winding ?? false,
      asked: how.asked ?? false,
    });

  test("below its goal's number the state; from it the hand-off request until the session took one; then the wind-down", () => {
    expect([1, 2, 3, 4].map((count) => step(count, 5))).toEqual([
      "state",
      "state",
      "state",
      "state",
    ]);
    expect(step(5, 5)).toBe("hand_off");
    expect(step(6, 5, { asked: true })).toBe("wind_down");
    expect(step(9, 5, { asked: true })).toBe("wind_down");
    // One: the first compaction asks, the second winds down.
    expect(step(1, 1)).toBe("hand_off");
    expect(step(2, 1, { asked: true })).toBe("wind_down");
  });

  test("a request its session never took is asked again at the next two compactions, not answered with a wind-down (PC fix 1, n1 and PC-2)", () => {
    // Past the number with no request taken — refused by the harness, or still waiting
    // in Pi's queue when the next compaction came: the request again, not the wind-down.
    expect([6, 7].map((count) => step(count, 5))).toEqual([
      "hand_off",
      "hand_off",
    ]);
    expect(step(2, 1)).toBe("hand_off");
    // Below the number nothing was asked, whatever the mark says.
    expect(step(4, 5, { asked: true })).toBe("state");
  });

  test("the hand-off has an upper bound: at the number plus three the attempt is wound down whether or not its session took a request (PC fix 2, R2-2)", () => {
    expect(HAND_OFF_BOUND).toBe(3);
    // Asked at N, N+1 and N+2; wound down at N+3 and at any compaction after it.
    expect([5, 6, 7, 8, 9, 12].map((count) => step(count, 5))).toEqual([
      "hand_off",
      "hand_off",
      "hand_off",
      "wind_down",
      "wind_down",
      "wind_down",
    ]);
    expect([1, 2, 3, 4].map((count) => step(count, 1))).toEqual([
      "hand_off",
      "hand_off",
      "hand_off",
      "wind_down",
    ]);
    // Taken or not makes no difference at the bound; a wind-down under way is not repeated.
    expect(step(8, 5, { asked: true })).toBe("wind_down");
    expect(step(8, 5, { winding: true })).toBe("state");
  });

  test("an attempt already winding down is asked nothing more, and one started before the setting has no number", () => {
    expect(step(5, 5, { winding: true })).toBe("state");
    expect(step(6, 5, { winding: true, asked: true })).toBe("state");
    expect(step(1, null)).toBe("state");
    expect(step(40, null, { asked: true })).toBe("state");
  });

  test("the request is owed from the number on until the session took one", () => {
    const due = (count: number, handOffAfter: number | null, asked = false) =>
      handOffDue({ count, handOffAfter, asked });
    expect([4, 5, 6].map((count) => due(count, 5))).toEqual([
      false,
      true,
      true,
    ]);
    expect(due(6, 5, true)).toBe(false);
    expect(due(9, null)).toBe(false);
  });
});

describe("how the message is delivered", () => {
  test("at the next step of the turn in flight on either driver: never a queued message, never a Send now", () => {
    expect(COMPACTION_STEER_URGENCY).toBe("next_step");
  });
});
