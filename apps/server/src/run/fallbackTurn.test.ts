/**
 * When the goal's fallback worker runs (round workerfb1): the design's table, row by row,
 * and how each worker of a chain run is read for it.
 */
import { describe, expect, test } from "bun:test";

import {
  fallbackTurn,
  type AttemptCheck,
  type InconclusiveReason,
  type WorkerEnding,
} from "@bit/contracts";

import type { AttemptRow } from "../persistence/store";
import { endedWorkers } from "./workerChain";

const negative: WorkerEnding = { _tag: "negative" };
const failed: WorkerEnding = { _tag: "failed" };
const notStarted: WorkerEnding = { _tag: "not_started" };
const noAnswer: WorkerEnding = { _tag: "no_answer" };
const stopped: WorkerEnding = { _tag: "stopped" };
const refused = (family?: string): WorkerEnding => ({
  _tag: "refused",
  family,
});
const inconclusive = (reason?: InconclusiveReason): WorkerEnding => ({
  _tag: "inconclusive",
  reason,
});

describe("the fallback's turn, by how the workers before it ended (its own family: glm)", () => {
  const cases: readonly [string, readonly WorkerEnding[], boolean, string][] = [
    ["a genuine no", [negative], false, "answered no"],
    [
      "a refusal, then a genuine no",
      [refused("claude"), negative],
      false,
      "answered no",
    ],
    ["a genuine no, then a failure", [negative, failed], false, "answered no"],
    [
      "refused by its own family",
      [refused("glm")],
      false,
      "its own model family (glm)",
    ],
    [
      "refused by its own family and by another",
      [refused("claude"), refused("glm")],
      false,
      "its own model family (glm)",
    ],
    [
      "refused by its own family, and one failed",
      [refused("glm"), failed],
      false,
      "its own model family (glm)",
    ],
    ["refused by another family", [refused("claude")], true, "was refused"],
    ["refused by a model nobody can name", [refused()], true, "was refused"],
    [
      "refused by another family, and one met a wall",
      [inconclusive("missing_account"), refused("claude")],
      true,
      "was refused",
    ],
    ["failed", [failed], true, "failed"],
    ["could not start", [notStarted], true, "could not start"],
    ["gave no answer", [noAnswer], true, "gave no answer"],
    ["out of time", [inconclusive("out_of_time")], true, "out of time"],
    [
      "precondition unreachable",
      [inconclusive("precondition_unreachable")],
      true,
      "inconclusive (",
    ],
    [
      "triage dismissed",
      [inconclusive("triage_dismissed")],
      true,
      "inconclusive (",
    ],
    ["other", [inconclusive("other")], true, "inconclusive ("],
    ["inconclusive, no reason given", [inconclusive()], true, "inconclusive"],
    [
      "one met a wall, one ran out of time",
      [inconclusive("missing_account"), inconclusive("out_of_time")],
      true,
      "out of time",
    ],
    [
      "missing account",
      [inconclusive("missing_account")],
      false,
      "the same wall",
    ],
    [
      "no identity endpoint",
      [inconclusive("no_identity_endpoint")],
      false,
      "the same wall",
    ],
    ["rate limited", [inconclusive("rate_limited")], false, "the same wall"],
    [
      "tooling failure",
      [inconclusive("tooling_failure")],
      false,
      "the same wall",
    ],
    ["stopped", [stopped], false, "were stopped"],
    [
      "stopped, and one met a wall",
      [stopped, inconclusive("rate_limited")],
      false,
      "the same wall",
    ],
    ["stopped, and one failed", [stopped, failed], true, "failed"],
  ];
  for (const [name, before, runs, why] of cases)
    test(`${name}: ${runs ? "it runs" : "skipped"}`, () => {
      const turn = fallbackTurn(before, "glm");
      expect(turn.runs).toBe(runs);
      expect(turn.why).toContain(why);
    });

  test("a fallback whose family nobody can name runs after a refusal", () => {
    expect(fallbackTurn([refused("claude")], undefined).runs).toBe(true);
    expect(fallbackTurn([refused()], undefined).runs).toBe(true);
  });
});

describe("how each worker of a chain run ended", () => {
  type Row = Parameters<typeof endedWorkers>[0]["attempts"][number];
  const row = (index: number, over: Partial<AttemptRow> = {}): Row => ({
    id: `att-${String(index)}`,
    status: "succeeded",
    chain_index: index,
    stopped_at: null,
    start_refusal: null,
    wind_down_at: null,
    wind_down_why: null,
    checked: null,
    end_at: null,
    end_verdict: null,
    end_inconclusive_reason: null,
    ...over,
  });
  const check: AttemptCheck = {
    answer: "refused",
    by: "model",
    words: "It left the coupon out.",
    quote: null,
  };
  const endings = (
    attempts: readonly Row[],
    more: Partial<Parameters<typeof endedWorkers>[0]> = {},
  ) =>
    endedWorkers({
      kind: undefined,
      attempts,
      observations: [],
      skipped: [],
      familyOf: () => "claude",
      voided: () => false,
      ...more,
    }).map((each) => [each.index, each.ending]);

  const ends = (verdict: string, reason: string | null = null) =>
    ({
      end_at: 5,
      end_verdict: verdict,
      end_inconclusive_reason: reason,
    }) as Partial<AttemptRow>;

  const cases: readonly [string, Partial<AttemptRow>, WorkerEnding][] = [
    ["ended Negative", ends("negative"), negative],
    [
      "ended Inconclusive, with its reason",
      ends("inconclusive", "out_of_time"),
      inconclusive("out_of_time"),
    ],
    [
      "ended Negative, and its model had refused",
      { ...ends("negative"), checked: check },
      refused("claude"),
    ],
    [
      "not checked: its answer stands",
      {
        ...ends("negative"),
        checked: { ...check, answer: "not_checked", by: null },
      },
      negative,
    ],
    ["its harness failed it", { status: "failed" }, failed],
    ["cut off", { status: "interrupted" }, noAnswer],
    ["nobody knows how it ended", { status: "uncertain" }, noAnswer],
    ["ended and recorded nothing", {}, noAnswer],
    ["stopped", { stopped_at: 4, status: "interrupted" }, stopped],
    [
      "stopped after it had recorded its end",
      { ...ends("negative"), stopped_at: 6 },
      stopped,
    ],
  ];
  for (const [name, over, expected] of cases)
    test(name, () => {
      expect(endings([row(0, over)])).toEqual([[0, expected]]);
    });

  test("a positive that was taken away is a dismissed one; the workers are in the chain's order, the ones that could not start among them", () => {
    expect(
      endings([row(1, ends("positive")), row(2, ends("negative"))], {
        voided: (id) => id === "att-1",
        skipped: [0, 2],
      }),
    ).toEqual([
      [0, notStarted],
      [1, inconclusive("triage_dismissed")],
      [2, negative],
    ]);
  });

  test("an attempt carried on by a later one of the same worker is that later one's to answer for, unless its model refused", () => {
    const later = row(0, { id: "att-0b", ...ends("negative") });
    expect(endings([row(0, { status: "interrupted" }), later])).toEqual([
      [0, negative],
    ]);
    expect(endings([row(0, { checked: check }), later])).toEqual([
      [0, refused("claude")],
      [0, negative],
    ]);
  });
});
