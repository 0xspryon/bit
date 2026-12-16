/**
 * An outcome's and a verdict's polarity (fup, F-E5; the operator, 2026-12-16): both say
 * whether the claim the worker was spawned for held, never whether a vulnerability exists.
 * Seen live (encv): asked whether an order is returned only to its owner, Claude Code
 * recorded the weakness it found as its own claim, outcome positive; Pi recorded the
 * intent's claim, outcome negative. These pin the rule where the two are chosen: the
 * tools' descriptions and the input schema's field descriptions a model reads.
 */
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";

import {
  END_ATTEMPT_DESCRIPTION,
  RECORD_OBSERVATION_DESCRIPTION,
  RecordObservation,
} from "./tools";

const flat = (text: string) => text.replace(/\s+/g, " ");

describe("an outcome is about the intent's claim, in the intent's direction (fup, F-E5)", () => {
  test("record_observation ties tested_claim to the intent's claim and its outcome to whether that held", () => {
    const text = flat(RECORD_OBSERVATION_DESCRIPTION);
    for (const needle of [
      "Outcome says whether the claim held, never whether you found a weakness.",
      "When the observation answers your intent, tested_claim is your intent's claim as the intent states it — what a yes to its question asserts — in its own direction: never its opposite, and never the weakness you found reworded as the claim.",
      "If the intent's claim did not hold, record that claim with outcome 'negative', whatever made it fail, and cite the requests that show it; a weakness that refutes the claim is a negative of that claim, not a positive of another one.",
    ])
      expect(text).toContain(needle);
  });

  test("end_attempt's verdict is about the same claim", () => {
    expect(flat(END_ATTEMPT_DESCRIPTION)).toContain(
      "The claim is the intent's, as the intent states it — what a yes to its question asserts — and the verdict says whether it held, never whether you found a weakness: a claim refuted by what you found is 'negative', whatever that finding means.",
    );
  });

  test("the schema a model reads says the same of tested_claim and outcome", () => {
    const schema = JSON.stringify(
      Schema.toJsonSchemaDocument(RecordObservation.parametersSchema),
    );
    expect(schema).toContain(
      "When it answers your intent: the intent's own claim as the intent states it, in its direction (what a yes to its question asserts), never its opposite or the weakness you found.",
    );
    expect(schema).toContain(
      "Whether tested_claim held under your cases: positive it held, negative it did not, inconclusive the test could not decide. Never whether you found a weakness.",
    );
  });
});
