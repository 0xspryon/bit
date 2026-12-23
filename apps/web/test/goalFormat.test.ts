/**
 * `notRunnableBecause`'s sentence for an intent under a paused goal, and the words a goal's
 * wind-down is said in (slice 6d, bug-forge B): the goal's line and an attempt's two words.
 */
import { describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

import {
  ageText,
  attemptChip,
  attemptCompactionLine,
  attemptStateLabel,
  clockLeft,
  dispositionLabel,
  endBasisLines,
  goalDefinitionLine,
  goalDefinitionRows,
  goalStatusLabel,
  hasUnknownOutcome,
  notRunnableBecause,
  outcomeSentence,
  parkedTurnWords,
  parkedWords,
  reasonLabel,
  resumeWorkerIndex,
  windDownLine,
  windDownReasonLabel,
  withReason,
} from "../src/lib/goalFormat";

const open = { status: "open", claimedByAttemptId: null } as const;

describe("notRunnableBecause on a paused goal", () => {
  // Run is offered only on a running goal, so a goal that has never started has no
  // sentence of its own here (bug-forge B, phase A review 2: the argument was unreachable).
  test("a paused goal says resume it", () => {
    expect(notRunnableBecause(open, "paused")).toBe(
      "This goal is paused, and nothing new runs under it until it is resumed.",
    );
  });

  test("a running goal's open intent can run", () => {
    expect(notRunnableBecause(open, "running")).toBeNull();
  });
});

describe("a goal's wind-down in words (slice 6d)", () => {
  test("the goal's line: what it is doing, how many agents, how long at the latest", () => {
    const at = 1_000_000;
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 2, deadlineAt: at + 252_000 },
        at,
      ),
    ).toBe("Pausing · 2 agents winding down · 4:12 left");
    expect(
      windDownLine(
        { why: "ended", startedAt: at, agents: 1, deadlineAt: at + 5_000 },
        at,
      ),
    ).toBe("Ending · 1 agent winding down · 0:05 left");
    expect(
      windDownLine(
        { why: "completed", startedAt: at, agents: 0, deadlineAt: at },
        at,
      ),
    ).toBe("Completing · winding down");
    expect(clockLeft(at, at + 10_000)).toBe("0:00");
    // Resumed inside the window (bug-forge B fix 1, L3): not "Pausing" any more.
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 2, deadlineAt: at + 44_000 },
        at,
        "running",
      ),
    ).toBe("Resumed · 2 agents still winding down · 0:44 left");
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 0, deadlineAt: at },
        at,
        "running",
      ),
    ).toBe("Resumed · still winding down");
    expect(
      windDownLine(
        { why: "paused", startedAt: at, agents: 1, deadlineAt: at + 5_000 },
        at,
        "paused",
      ),
    ).toBe("Pausing · 1 agent winding down · 0:05 left");
  });

  const attempt = (
    over: Partial<IntentView["attemptList"][number]>,
  ): IntentView["attemptList"][number] =>
    ({
      status: "interrupted",
      startRefusal: null,
      stop: null,
      result: null,
      windDown: null,
      ...over,
    }) as IntentView["attemptList"][number];

  const wind = {
    why: "paused" as const,
    at: 1,
    message: "wrap up",
    forceStoppedAt: null,
    uncertainCall: null,
  };

  test("an attempt's two words: winding down while it runs, then why — or that it was force-stopped", () => {
    expect(attemptStateLabel(attempt({ status: "running" }))).toBe("Running");
    expect(
      attemptStateLabel(attempt({ status: "running", windDown: wind })),
    ).toBe("Winding down");
    expect(attemptStateLabel(attempt({ windDown: wind }))).toBe("Goal paused");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, why: "ended" } })),
    ).toBe("Goal ended");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, why: "completed" } })),
    ).toBe("Goal completed");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, forceStoppedAt: 2 } })),
    ).toBe("Force-stopped");
    // The operator's own Stop during it is theirs.
    expect(
      attemptStateLabel(
        attempt({ windDown: wind, stop: { reason: null, at: 2 } }),
      ),
    ).toBe("Stopped by you");
  });

  test("a wind-down the server's stop cut off is never a two-word reason it was given (bug-forge B fix 1, M1)", () => {
    // Nobody can say how it ended: Outcome unknown beats the wind-down.
    expect(
      attemptStateLabel(
        attempt({
          status: "uncertain",
          windDown: { ...wind, end: "server_stopped" },
        }),
      ),
    ).toBe("Outcome unknown");
    expect(
      attemptStateLabel(attempt({ status: "uncertain", windDown: wind })),
    ).toBe("Outcome unknown");
    // A shutdown settled it interrupted: said as the server's stop.
    expect(
      attemptStateLabel(
        attempt({ windDown: { ...wind, end: "server_stopped" } }),
      ),
    ).toBe("Server stopped");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, end: "lost" } })),
    ).toBe("Session lost");
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, end: "answered" } })),
    ).toBe("Goal paused");
  });
});

describe("an attempt and its session's compactions (findings loop PC)", () => {
  const attempt = (
    over: Partial<IntentView["attemptList"][number]>,
  ): IntentView["attemptList"][number] =>
    ({
      status: "interrupted",
      startRefusal: null,
      stop: null,
      result: null,
      windDown: null,
      ...over,
    }) as IntentView["attemptList"][number];

  const wind = {
    why: "compactions" as const,
    at: 1,
    message: "wrap up",
    forceStoppedAt: null,
    uncertainCall: null,
  };

  test("the line names the count and the two settings the attempt started under, and says once bit asked", () => {
    expect(
      attemptCompactionLine({
        count: 2,
        resendState: true,
        handOffAfter: 5,
        handOffAskedAt: null,
      }),
    ).toBe("Compactions: 2 · Re-send state: on · Hand off after: 5");
    expect(
      attemptCompactionLine({
        count: 3,
        resendState: false,
        handOffAfter: 2,
        handOffAskedAt: 1_700_000_000_000,
      }),
    ).toBe("Compactions: 3 · Re-send state: off · Hand off after: 2 (asked)");
    // Started under the settings, never compacted: the settings are still its own.
    expect(
      attemptCompactionLine({
        count: 0,
        resendState: true,
        handOffAfter: 5,
        handOffAskedAt: null,
      }),
    ).toBe("Compactions: 0 · Re-send state: on · Hand off after: 5");
  });

  test("an attempt from before the settings says only its count, and nothing when it never compacted", () => {
    expect(
      attemptCompactionLine({
        count: 1,
        resendState: null,
        handOffAfter: null,
        handOffAskedAt: null,
      }),
    ).toBe("Compactions: 1");
    expect(
      attemptCompactionLine({
        count: 0,
        resendState: null,
        handOffAfter: null,
        handOffAskedAt: null,
      }),
    ).toBeUndefined();
    // A server that sends no compaction part at all.
    expect(attemptCompactionLine(undefined)).toBeUndefined();
  });

  test("a wind-down for compactions has its own words on the card and the chip", () => {
    expect(windDownReasonLabel("compactions")).toBe("Too many compactions");
    expect(
      attemptStateLabel(attempt({ status: "running", windDown: wind })),
    ).toBe("Winding down");
    expect(attemptStateLabel(attempt({ windDown: wind }))).toBe(
      "Too many compactions",
    );
    expect(
      attemptStateLabel(attempt({ windDown: { ...wind, forceStoppedAt: 2 } })),
    ).toBe("Force-stopped");
    const running = attemptChip(attempt({ status: "running", windDown: wind }));
    expect(running.label).toBe("Winding down");
    expect(running.lead).toBe("Asked to wrap up: too many compactions");
    const ended = attemptChip(attempt({ windDown: wind }));
    expect(ended.label).toBe("Too many compactions");
    expect(ended.lead).toBe(
      "Ended by bit: its session compacted again after it was asked to hand off",
    );
  });
});

describe("an attempt whose positive was dismissed is never shown Positive (F4 review 1, L4)", () => {
  const attempt = (
    over: Partial<IntentView["attemptList"][number]>,
  ): IntentView["attemptList"][number] =>
    ({
      status: "succeeded",
      startRefusal: null,
      stop: null,
      result: null,
      windDown: null,
      ...over,
    }) as IntentView["attemptList"][number];
  const ended = {
    verdict: "positive" as const,
    reason: "5010 shows it.",
    summary: null,
    at: 2,
  };

  test("its chip says Positive dismissed, in the neutral kind, where it would have been green", () => {
    // Before the dismissal: the worker's own Positive.
    expect(attemptChip(attempt({ result: "positive", end: ended })).kind).toBe(
      "positive",
    );
    const dismissed = attempt({ end: ended, positiveDismissed: true });
    expect(attemptChip(dismissed)).toEqual({
      label: "Positive dismissed",
      kind: "none",
      lead: "",
    });
    expect(attemptStateLabel(dismissed)).toBe("Positive dismissed");
  });

  test("a worker's own Inconclusive or Negative end keeps its chip when its pending positive is dismissed later (F4 review 2, N1)", () => {
    for (const verdict of ["inconclusive", "negative"] as const) {
      const own = attempt({
        result: verdict,
        end: { ...ended, verdict },
        positiveDismissed: true,
      });
      const word = verdict === "inconclusive" ? "Inconclusive" : "Negative";
      expect(attemptChip(own)).toEqual({
        label: word,
        kind: verdict,
        lead: "",
      });
      expect(attemptStateLabel(own)).toBe(word);
    }
    // No verdict of its own (it recorded the positive and its turn ended): still dismissed.
    expect(
      attemptStateLabel(attempt({ end: null, positiveDismissed: true })),
    ).toBe("Positive dismissed");
  });

  test("a verdict given while the goal wound down is not shown Positive either, and keeps why it ended", () => {
    const wound = attempt({
      end: ended,
      positiveDismissed: true,
      windDown: {
        why: "paused",
        at: 1,
        message: "wrap up",
        forceStoppedAt: null,
        uncertainCall: null,
      },
    });
    expect(attemptChip(wound)).toEqual({
      label: "Positive dismissed",
      kind: "none",
      lead: "Ended when you paused the goal",
    });
    // Without the dismissal the same attempt is its worker's Positive.
    expect(
      attemptChip({ ...wound, positiveDismissed: undefined } as never).label,
    ).toBe("Positive");
  });

  test("what stopped or broke it still comes first; a positive left standing is still Positive", () => {
    expect(
      attemptStateLabel(
        attempt({ status: "failed", positiveDismissed: true, end: ended }),
      ),
    ).toBe("Failed");
    expect(attemptChip(attempt({ result: "positive", end: ended })).label).toBe(
      "Positive",
    );
  });
});

describe("where a resume starts after a wind-down (slice 6d)", () => {
  const intent = { chain: [{}, {}] } as unknown as IntentView;
  test("a wound-down attempt keeps its place: its own worker carries on; a finished one hands on", () => {
    const wound = {
      chainIndex: 0,
      stop: null,
      windDown: {
        why: "paused" as const,
        at: 1,
        message: "",
        forceStoppedAt: null,
        uncertainCall: null,
      },
    } as unknown as IntentView["attemptList"][number];
    expect(resumeWorkerIndex(intent, wound)).toBe(0);
    expect(
      resumeWorkerIndex(intent, {
        ...wound,
        windDown: null,
      } as IntentView["attemptList"][number]),
    ).toBe(1);
  });
});

/** Review 2's survivor W11 (bug-forge C1 fix 2, L3): the server's `unknownOutcomes` rule. */
describe("hasUnknownOutcome", () => {
  const withLast = (
    status: IntentView["status"],
    last: "uncertain" | "succeeded",
  ): IntentView =>
    ({
      status,
      attemptList: [{ status: "succeeded" }, { status: last }],
    }) as unknown as IntentView;

  test("an open or claimed intent whose newest attempt is uncertain", () => {
    expect(hasUnknownOutcome(withLast("open", "uncertain"))).toBe(true);
    expect(hasUnknownOutcome(withLast("claimed", "uncertain"))).toBe(true);
  });

  test("not a finished intent, nor one whose newest attempt settled", () => {
    expect(hasUnknownOutcome(withLast("completed_negative", "uncertain"))).toBe(
      false,
    );
    expect(hasUnknownOutcome(withLast("open", "succeeded"))).toBe(false);
  });
});

describe("ageText (bug-forge C2: A8's Updated column and A9 H3's rounds)", () => {
  const NOW = 1_800_000_000_000;
  test("now, minutes, hours, then the date", () => {
    expect(ageText(NOW - 20_000, NOW)).toBe("now");
    expect(ageText(NOW - 4 * 60_000, NOW)).toBe("4 min");
    expect(ageText(NOW - 2 * 3_600_000, NOW)).toBe("2 h");
    expect(ageText(NOW - 3 * 86_400_000, NOW)).toMatch(/\d/);
    expect(ageText(NOW - 3 * 86_400_000, NOW)).not.toContain("h");
  });
});

describe("why a result is inconclusive, beside the word (findings loop F1)", () => {
  type Attempt = IntentView["attemptList"][number];
  const attempt = (over: Partial<Attempt>): Attempt =>
    ({
      status: "succeeded",
      startRefusal: null,
      stop: null,
      result: null,
      windDown: null,
      ...over,
    }) as Attempt;
  const ended = (
    verdict: "positive" | "negative" | "inconclusive" | null,
    inconclusiveReason?: "rate_limited" | "missing_account",
  ): NonNullable<Attempt["end"]> => ({
    verdict,
    reason: "why",
    summary: "next",
    at: 1,
    ...(inconclusiveReason === undefined ? {} : { inconclusiveReason }),
  });

  test("every reason has its label, and no reason has none", () => {
    expect(
      (
        [
          "rate_limited",
          "missing_account",
          "precondition_unreachable",
          "tooling_failure",
          "out_of_time",
          "other",
        ] as const
      ).map((reason) => reasonLabel(reason)),
    ).toEqual([
      "Rate-limited",
      "Missing account",
      "Precondition unreachable",
      "Tooling failure",
      "Out of time",
      "Other",
    ]);
    expect(reasonLabel(undefined)).toBeUndefined();
    expect(reasonLabel(null)).toBeUndefined();
    expect(withReason("inconclusive", "out_of_time")).toBe(
      "inconclusive · Out of time",
    );
    expect(withReason("inconclusive", undefined)).toBe("inconclusive");
  });

  test("an attempt's chip keeps its word and carries the reason beside it; without one it is as it was", () => {
    const named = attempt({
      result: "inconclusive",
      end: ended("inconclusive", "rate_limited"),
    });
    expect(attemptChip(named)).toEqual({
      label: "Inconclusive",
      kind: "inconclusive",
      lead: "",
      reason: "Rate-limited",
    });
    // The Workers table's one-phrase label stays as it was: its cell is the narrowest.
    expect(attemptStateLabel(named)).toBe("Inconclusive");
    // An end from before reasons existed, and a result derived from observations alone.
    for (const plain of [
      attempt({ result: "inconclusive", end: ended("inconclusive") }),
      attempt({ result: "inconclusive" }),
    ]) {
      expect(attemptChip(plain)).toEqual({
        label: "Inconclusive",
        kind: "inconclusive",
        lead: "",
      });
      expect(attemptStateLabel(plain)).toBe("Inconclusive");
    }
    // Any other chip carries none.
    expect(
      "reason" in
        attemptChip(attempt({ result: "negative", end: ended("negative") })),
    ).toBe(false);
    expect(
      "reason" in
        attemptChip(
          attempt({
            status: "uncertain",
            result: "inconclusive",
            end: ended("inconclusive", "rate_limited"),
          }),
        ),
    ).toBe(false);
  });

  test("a wind-down's Inconclusive verdict keeps its lead and adds the reason", () => {
    const chip = attemptChip(
      attempt({
        result: "inconclusive",
        end: ended("inconclusive", "missing_account"),
        windDown: {
          why: "paused",
          at: 1,
          message: "wrap up",
          forceStoppedAt: null,
          uncertainCall: null,
        },
      }),
    );
    expect(chip).toEqual({
      label: "Inconclusive",
      kind: "inconclusive",
      lead: "Ended when you paused the goal",
      reason: "Missing account",
    });
  });

  test("a completed intent's status box says why, when its worker's end named a reason", () => {
    const intent = (over: Partial<IntentView>): IntentView =>
      ({
        status: "completed_inconclusive",
        attemptList: [],
        ...over,
      }) as IntentView;
    expect(outcomeSentence(intent({ inconclusiveReason: "out_of_time" }))).toBe(
      "Completed · Inconclusive · Out of time — its workers ran out without a positive or a clear negative, under the conditions its attempts recorded.",
    );
    expect(outcomeSentence(intent({}))).toBe(
      "Completed · Inconclusive — its workers ran out without a positive or a clear negative, under the conditions its attempts recorded.",
    );
  });
});

describe("a parked worker whose run did not end by itself (Follow-ups F, R2-n1)", () => {
  const parked = {
    attemptId: "att_1",
    reportId: "rpt_1",
    with: "reviewer",
    wakeDue: false,
    since: 1,
  } as const;
  const rest =
    "its report rpt_1 is checked. It takes no place under Run at most, and bit wakes its session with the verdict.";

  test("only a run that ended by itself 'ended its turn'; a lost, cut-off or failed one says so, as the history does", () => {
    expect(parkedWords(parked, "running", "succeeded")).toBe(
      `Its turn ended while ${rest}`,
    );
    expect(parkedWords(parked, "running", "uncertain")).toBe(
      `Its session ended without bit learning how its last turn went, while ${rest}`,
    );
    expect(parkedWords(parked, "running", "interrupted")).toBe(
      `It was cut off while ${rest}`,
    );
    expect(parkedWords(parked, "running", "failed")).toBe(
      `Its turn failed while ${rest}`,
    );
    expect(
      parkedWords({ ...parked, with: "operator" }, "running", "uncertain"),
    ).toBe(
      "Its session ended without bit learning how its last turn went, while its report rpt_1 was checked, and the check failed: the report waits for you. bit wakes its session when you Accept or Return it.",
    );
  });

  test("the transcript's closing line draws the same distinction", () => {
    expect(parkedTurnWords("succeeded")).toBe(
      "This turn ended to wait for its report's verdict, and bit parked the attempt.",
    );
    expect(parkedTurnWords("uncertain")).toBe(
      "This session ended without bit learning how its last turn went, while its report was checked, and bit parked the attempt.",
    );
    expect(parkedTurnWords("interrupted")).toBe(
      "This turn was cut off while its report was checked, and bit parked the attempt.",
    );
    expect(parkedTurnWords("failed")).toBe(
      "This turn failed while its report was checked, and bit parked the attempt.",
    );
  });
});

describe("a goal's definition and how a planner's close reads (round goaldef)", () => {
  test("the definition's rows and its one line leave an empty criterion out", () => {
    const plain = { endsOnFinding: true } as const;
    expect(goalDefinitionRows(plain).map((row) => row.label)).toEqual([
      "Ends on a finding",
    ]);
    expect(goalDefinitionLine(plain)).toBe("Ends on a finding");
    const knowledge = {
      endsOnFinding: false,
      positiveCriterion: "",
      negativeCriterion: "Every variant was tried.",
    } as const;
    expect(goalDefinitionRows(knowledge).map((row) => row.label)).toEqual([
      "Ends on a finding",
      "End as a confident negative when",
    ]);
    expect(goalDefinitionLine(knowledge)).toBe(
      "Knowledge goal · Negative when: Every variant was tried.",
    );
  });

  test("Not met reads ruled out only when the planner's basis says so", () => {
    expect(goalStatusLabel({ status: "completed_not_met" })).toBe(
      "Completed · Not met",
    );
    expect(
      goalStatusLabel({
        status: "completed_not_met",
        endBasis: { kind: "ruled_out", findingIds: [], observationIds: ["o"] },
      }),
    ).toBe("Not met · ruled out");
    expect(goalStatusLabel({ status: "running" })).toBe("Running");
  });

  test("a close's basis: the findings, no finding with why, or the negatives; then the criterion", () => {
    expect(endBasisLines({})).toEqual([]);
    expect(
      endBasisLines({
        endBasis: {
          kind: "no_finding",
          findingIds: [],
          observationIds: [],
          noFindingReason: "The key is the account id.",
          criterion: "The key is named.",
        },
      }),
    ).toEqual([
      "Basis: no finding. The key is the account id.",
      "Criterion satisfied: The key is named.",
    ]);
    expect(
      endBasisLines({
        endBasis: {
          kind: "finding",
          findingIds: ["F-1", "F-2"],
          observationIds: [],
        },
      }),
    ).toEqual(["Basis: 2 findings (F-1, F-2)"]);
  });

  test("out of ideas is said as that, and ruled out says it ended the goal", () => {
    expect(dispositionLabel("no_useful_next_action")).toBe(
      "Out of ideas: nothing worth doing here",
    );
    expect(dispositionLabel("ruled_out")).toBe(
      "Ruled out — this ended the goal as not met",
    );
  });
});
