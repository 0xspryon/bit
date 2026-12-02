/**
 * What a compaction comes to (findings loop PC): the signal read off a narration entry, the
 * step an attempt's count and number give, and how the message is delivered per driver.
 */
import { describe, expect, test } from "bun:test";

import type { HarnessNarration } from "../harness/agentHarness";
import {
  compactionOf,
  compactionSteerUrgency,
  compactionStep,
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
  const step = (count: number, handOffAfter: number | null, winding = false) =>
    compactionStep({ count, handOffAfter, windingDown: winding });

  test("below its goal's number the state; at it the hand-off request; past it the wind-down", () => {
    expect([1, 2, 3, 4].map((count) => step(count, 5))).toEqual([
      "state",
      "state",
      "state",
      "state",
    ]);
    expect(step(5, 5)).toBe("hand_off");
    expect(step(6, 5)).toBe("wind_down");
    expect(step(9, 5)).toBe("wind_down");
    // One: the first compaction asks, the second winds down.
    expect(step(1, 1)).toBe("hand_off");
    expect(step(2, 1)).toBe("wind_down");
  });

  test("an attempt already winding down is asked nothing more, and one started before the setting has no number", () => {
    expect(step(5, 5, true)).toBe("state");
    expect(step(6, 5, true)).toBe("state");
    expect(step(1, null)).toBe("state");
    expect(step(40, null)).toBe("state");
  });
});

describe("how the message is delivered", () => {
  test("Pi's steer at the next step boundary; Claude Code's queued message, never its Send now", () => {
    expect(compactionSteerUrgency("pi")).toBe("preemptive");
    expect(compactionSteerUrgency("claude-code")).toBe("queued");
    expect(compactionSteerUrgency("stub")).toBe("queued");
  });
});
