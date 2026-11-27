/**
 * The round read set (thin briefing fix 1, M2) on its own: keyed by the round credential's
 * scope and fence, and bounded. The gate it backs is tested over MCP in
 * `plannerTools.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  MAX_SESSIONS,
  makeRoundReads,
  type RoundCallerContext,
} from "./roundReads";

const caller = (roundId: string, roundFence = 1): RoundCallerContext => ({
  _tag: "round",
  callerScope: `target-1/round/${roundId}`,
  targetId: "target-1",
  goalId: "goal-1",
  roundId,
  roundFence,
});

describe("the round read set", () => {
  test("an id counts only for the session and kind that read it", () => {
    const reads = makeRoundReads();
    reads.mark(caller("rnd-1"), "observation", "obs_1");
    expect(
      reads.unread(caller("rnd-1"), "observation", ["obs_1", "obs_2"]),
    ).toEqual(["obs_2"]);
    // Another round, a superseded fence, another kind: none of them read it.
    expect(reads.unread(caller("rnd-2"), "observation", ["obs_1"])).toEqual([
      "obs_1",
    ]);
    expect(reads.unread(caller("rnd-1", 2), "observation", ["obs_1"])).toEqual([
      "obs_1",
    ]);
    expect(reads.unread(caller("rnd-1"), "attempt", ["obs_1"])).toEqual([
      "obs_1",
    ]);
  });

  test("an id named twice is reported once", () => {
    const reads = makeRoundReads();
    expect(
      reads.unread(caller("rnd-1"), "attempt", ["att_1", "att_1"]),
    ).toEqual(["att_1"]);
  });

  test("past the bound the oldest session is forgotten, which only means a re-read", () => {
    const reads = makeRoundReads();
    for (let index = 0; index <= MAX_SESSIONS; index += 1)
      reads.mark(caller(`rnd-${String(index)}`), "observation", "obs_1");
    expect(reads.unread(caller("rnd-0"), "observation", ["obs_1"])).toEqual([
      "obs_1",
    ]);
    expect(
      reads.unread(caller(`rnd-${String(MAX_SESSIONS)}`), "observation", [
        "obs_1",
      ]),
    ).toEqual([]);
  });
});
