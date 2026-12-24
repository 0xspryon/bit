/** One intent in words (A20, round intentpage): what its row and its own page both say. */
import { describe, expect, test } from "bun:test";

import type { IntentAttemptView } from "@bit/contracts";

import {
  attemptInShort,
  closedInRound,
  generatedIn,
  holderOf,
  observationLabel,
  observationNumber,
  promotionNote,
} from "../src/lib/intentText";
import { AT, intentView } from "./fakeServer";

const attempt = (over: Partial<IntentAttemptView> = {}): IntentAttemptView => ({
  attemptId: "att_1",
  number: 1,
  status: "succeeded",
  chainIndex: 1,
  pill: { harness: null, model: "m-1", thinking: null },
  definitionId: "worker",
  harnessSessionId: null,
  startedAt: AT,
  endedAt: AT + 60_000,
  result: "negative",
  observationCount: 0,
  conditions: "",
  handoff: null,
  stop: null,
  failure: null,
  resumedFrom: null,
  startRefusal: null,
  steers: [],
  goalMessages: [],
  criticalRequests: [],
  ...over,
});

describe("an observation's number", () => {
  test("is the sequence in its id, without the zeros; another spelling keeps the id", () => {
    expect(observationNumber("obs_000013_att_9")).toBe(13);
    expect(observationLabel("obs_000013_att_9")).toBe("#13");
    expect(observationLabel("obs_13")).toBe("#13");
    expect(observationNumber("obs_13x")).toBeUndefined();
    expect(observationLabel("seeded")).toBe("seeded");
  });
});

describe("who holds a claimed intent", () => {
  const claimed = intentView({
    status: "claimed",
    claimedByAttemptId: "att_1",
    attemptList: [attempt({ status: "running" })],
  });
  test("by its place in the chain, and since when", () => {
    expect(holderOf(claimed, AT + 7 * 60_000)).toEqual({
      words: "claimed by Worker 2, 7 min ago",
      parked: false,
    });
  });
  test("nobody holds an open one", () => {
    expect(holderOf({ ...claimed, status: "open" }, AT)).toBeUndefined();
  });
});

describe("the round behind it", () => {
  const closed = intentView({
    status: "closed_by_planner",
    promotion: { roundId: "rnd_4", note: "Already answered.", at: AT } as never,
    closure: {
      roundId: "rnd_4",
      reason: "Already answered.",
      conditions: "",
      attemptIds: [],
      at: AT,
    } as never,
  });
  const rounds = [{ roundId: "rnd_4", number: 4 }];
  test("is named by number once the goal's rounds are read, and is You without one", () => {
    expect(generatedIn(closed, rounds)).toBe("Round 4 · Main agent");
    expect(generatedIn(closed, [])).toBe("A planner round · Main agent");
    expect(generatedIn(intentView({}), rounds)).toBe("You");
    expect([closedInRound(closed, rounds), closedInRound(closed, [])]).toEqual([
      ", round 4",
      "",
    ]);
  });
  test("a closed draft's note is its closure's reason, and is said once", () => {
    expect(promotionNote(closed)).toBe("");
    expect(promotionNote({ ...closed, status: "open" })).toBe(
      "Already answered.",
    );
  });
});

describe("a folded attempt in short", () => {
  test("a refused start, then a failure, then the handoff, then its conditions", () => {
    const conditions = "signed in as alice";
    const handoff = { state: "stored", summary: "s", reason: null } as never;
    expect([
      attemptInShort(
        attempt({ startRefusal: "no harness", failure: "exit 1", conditions }),
      ),
      attemptInShort(attempt({ failure: "exit 1", handoff, conditions })),
      attemptInShort(attempt({ handoff, conditions })),
      attemptInShort(attempt({ conditions })),
      attemptInShort(attempt()),
    ]).toEqual([
      "Could not start: no harness",
      "exit 1",
      "Handoff summary",
      "Conditions: signed in as alice",
      "",
    ]);
  });
});
