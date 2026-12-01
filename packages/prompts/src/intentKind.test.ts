/**
 * What a worker is told about its intent's kind (findings loop F5): the section that
 * travels inside the intent's question, so no brief file can drop it.
 */
import { describe, expect, test } from "bun:test";

import { withMarkerIds } from "@bit/contracts";

import {
  FINDING_NEGATIVE_HANDOFF_NOTE,
  WORKER_END_PROTOCOL,
  intentKindSection,
  withIntentKind,
  workerBriefValues,
} from "./index";

const MARKERS = withMarkerIds([
  { kind: "present", text: "the body holds account B's invoice" },
  { kind: "absent", text: "the response is 403 or 404" },
  { kind: "negative_control", text: "alice reads her own invoice" },
]);

describe("the worker's brief by intent kind", () => {
  test("an exploration intent's question is what it always was", () => {
    expect(intentKindSection({ intentId: "int_1", kind: "exploration" })).toBe(
      "",
    );
    expect(
      withIntentKind("Does the list honour ?account=?", {
        intentId: "int_1",
        kind: "exploration",
      }),
    ).toBe("Does the list honour ?account=?");
  });

  test("a finding intent: its markers verbatim with their ids, the intents to read first, and the shape of its end", () => {
    const section = intentKindSection({
      intentId: "int_7",
      kind: "finding",
      markers: MARKERS,
      linkedIntentIds: ["int_a", "int_b"],
    });
    expect(section).toContain("THIS IS A FINDING INTENT (int_7)");
    expect(section).toContain(
      "- P1 (present): the body holds account B's invoice",
    );
    expect(section).toContain("- A1 (absent): the response is 403 or 404");
    expect(section).toContain(
      "- N1 (negative control): alice reads her own invoice",
    );
    expect(section).toContain("read_intent(intent_id)");
    expect(section).toContain("- int_a\n- int_b");
    // A positive end reports the markers too, so the page can show what was seen.
    expect(section).toContain(
      'verdict "positive" with no finding_result — and marker_results',
    );
    expect(section).toContain('finding_result "markers_absent"');
    expect(section).toContain(
      'bit accepts it only when every negative control is "observed"',
    );
    expect(section).toContain('finding_result "inconclusive"');
    // The claim comes first, then the section, in the brief's question.
    const values = workerBriefValues({
      question: withIntentKind("GET /invoices/{id} returns any invoice.", {
        intentId: "int_7",
        kind: "finding",
        markers: MARKERS,
        linkedIntentIds: ["int_a"],
      }),
    });
    expect(values.variables.intent_question).toStartWith(
      "GET /invoices/{id} returns any invoice.\n\nTHIS IS A FINDING INTENT",
    );
  });

  test("a fact check quotes its statement and names fact_check_result; a verification names verification_result", () => {
    const fact = intentKindSection({
      intentId: "int_c",
      kind: "fact_check",
      statement: "Invoice totals are stored in cents.",
    });
    expect(fact).toContain("  Invoice totals are stored in cents.");
    expect(fact).toContain('fact_check_result "confirmed"');
    expect(fact).toContain('fact_check_result "not_confirmed"');
    expect(fact).toContain("A triager checks the result");
    const verification = intentKindSection({
      intentId: "int_v",
      kind: "verification",
    });
    expect(verification).toContain('verification_result "reproduced"');
    expect(verification).toContain('Never infer "fixed"');
  });

  test("the next worker after a Negative on a finding intent is told the summary is a claim to check", () => {
    expect(FINDING_NEGATIVE_HANDOFF_NOTE).toContain(
      "That is a claim to check, not a result",
    );
    expect(FINDING_NEGATIVE_HANDOFF_NOTE).toContain(
      "re-run the markers and the negative control yourself",
    );
  });

  test("the worker's protocol says where a result goes, and that an exploration intent takes none", () => {
    expect(WORKER_END_PROTOCOL).toContain(
      "finding_result, fact_check_result or",
    );
    expect(WORKER_END_PROTOCOL).toContain("An exploration intent takes no");
  });
});
