/** What overrules a decision an agent made for the operator, as things stand (round yolo1). */
import { describe, expect, test } from "bun:test";

import type { DecisionOverrule, WaitingDecision } from "@bit/contracts";

import { overruleOf } from "./yoloViews";

const at = (
  decision: WaitingDecision,
  subjectState: string,
  over: { readonly overruledAt?: number; readonly goalOpen?: boolean } = {},
) =>
  overruleOf(
    { decision, subjectState, overruledAt: over.overruledAt ?? null },
    over.goalOpen ?? true,
  );

describe("the one act that overrules a decision", () => {
  const cases: [WaitingDecision, string, DecisionOverrule | null][] = [
    ["run", "open", "withdraw_intent"],
    ["resume", "open", "withdraw_intent"],
    // It runs or is over: withdrawing is no longer what the intent's page offers.
    ["run", "claimed", null],
    ["run", "completed_positive", null],
    ["decline", "rejected", "reopen_intent"],
    ["withdraw", "rejected", "reopen_intent"],
    ["withdraw", "open", null],
    ["answer", "answered", "change_answer"],
    ["decline", "withdrawn", "change_answer"],
    ["approve", "approved", "retire_constraint"],
    ["approve", "retired", null],
    ["reject", "rejected", "approve_constraint"],
    ["unchecked", "pending", "check_it"],
    ["unchecked", "review_failed", "check_it"],
    ["unchecked", "valid", null],
  ];
  for (const [decision, state, act] of cases)
    test(`${decision}, now ${state}: ${act ?? "nothing"}`, () => {
      expect(at(decision, state)).toBe(act);
      expect(at(decision, state, { overruledAt: 5 })).toBeNull();
    });

  test("an ended goal's intents and questions stay as decided; the target's rules and an unchecked positive do not", () => {
    const ended = (decision: WaitingDecision, state: string) =>
      at(decision, state, { goalOpen: false });
    expect([
      ended("run", "open"),
      ended("decline", "rejected"),
      ended("answer", "answered"),
      ended("withdraw", "rejected"),
    ]).toEqual([null, null, null, null]);
    expect([
      ended("approve", "approved"),
      ended("reject", "rejected"),
      ended("unchecked", "pending"),
    ]).toEqual(["retire_constraint", "approve_constraint", "check_it"]);
  });
});
