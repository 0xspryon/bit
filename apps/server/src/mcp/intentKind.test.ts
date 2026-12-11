/**
 * The result rules of `end_attempt`, by intent kind (findings loop F5): the pure half,
 * `@bit/contracts`' `endResultProblem`. The store's half — that a refused end writes
 * nothing and leaves the attempt running — is `endAttemptResult.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  END_ATTEMPT_RESULT_LINES,
  endResultOf,
  endResultProblem,
  explorationResultRefusal,
  intentResultPhrase,
  markerResultLabel,
  fixedStatementRule,
  resultDismissedDetail,
  resultSameEvidenceRefusal,
  resultStrikesRefusal,
  withMarkerIds,
  type EndResultInput,
  type IntentKind,
  type MarkerResult,
} from "@bit/contracts";

import { END_ATTEMPT_DESCRIPTION } from "./tools";

const MARKERS = withMarkerIds([
  { kind: "present", text: "alice's token returns account B's invoice" },
  { kind: "absent", text: "the response is 403 or 404" },
  { kind: "negative_control", text: "alice reads her own invoice with 200" },
]);

const results = (
  present: MarkerResult["result"],
  absent: MarkerResult["result"],
  control: MarkerResult["result"],
): MarkerResult[] => [
  { marker: "P1", result: present, note: "req 12" },
  { marker: "A1", result: absent, note: "req 12" },
  { marker: "N1", result: control, note: "req 11" },
];

const end = (over: Partial<EndResultInput>): EndResultInput => ({
  intentId: "int_7",
  kind: "finding",
  verdict: "negative",
  markers: MARKERS,
  ...over,
});

/**
 * Whether a sentence tells a worker to end its attempt now. Every refusal about a result
 * leaves the attempt running, so none may: "call end_attempt" is only ever said after
 * "when you have finished testing" or as the retry of the call just refused.
 */
const readsAsEndNow = (text: string): boolean =>
  /\b(end|stop|finish|wrap up)\b[^.]{0,40}\bnow\b/i.test(text) ||
  /\byou must end\b|\bend your attempt\b(?! (was|with))|\bend the attempt\b/i.test(
    text,
  ) ||
  /\bcall end_attempt\b(?! (again|with))/i.test(text);

describe("marker ids", () => {
  test("each marker is named by its kind's letter and its place among that kind", () => {
    expect(
      withMarkerIds([
        { kind: "present", text: "a" },
        { kind: "negative_control", text: "b" },
        { kind: "present", text: "c" },
        { kind: "absent", text: "d" },
        { kind: "negative_control", text: "e" },
      ]).map((marker) => marker.id),
    ).toEqual(["P1", "N1", "P2", "A1", "N2"]);
  });

  test("a control's result reads as held or not, a marker's as seen or not", () => {
    expect(markerResultLabel("negative_control", "observed")).toBe("Held");
    expect(markerResultLabel("negative_control", "not_observed")).toBe(
      "Did not hold",
    );
    expect(markerResultLabel("present", "not_observed")).toBe("Not seen");
    expect(markerResultLabel("absent", "not_checked")).toBe("Not checked");
  });
});

describe("an exploration intent takes no result", () => {
  test("any result field is refused with the agreed sentence, naming the intent", () => {
    const agreed =
      "Intent int_7 is an exploration intent and takes no result. Keep recording what you find with `record_observation`. When you have finished testing, call `end_attempt` with your verdict only.";
    expect(explorationResultRefusal("int_7")).toBe(agreed);
    for (const over of [
      { findingResult: "markers_absent" },
      { factCheckResult: "confirmed" },
      { verificationResult: "reproduced" },
      { markerResults: [] },
    ] as const)
      expect(endResultProblem(end({ kind: "exploration", ...over }))).toBe(
        agreed,
      );
  });

  test("a verdict alone is accepted, and carries no result", () => {
    const input = end({ kind: "exploration", verdict: "positive" });
    expect(endResultProblem(input)).toBeUndefined();
    expect(endResultOf(input)).toBeNull();
  });
});

describe("the field for the intent's kind is required, and any other is refused naming the right one", () => {
  const cases: readonly {
    readonly kind: IntentKind;
    readonly own: string;
    readonly wrong: Partial<EndResultInput>;
    readonly wrongName: string;
  }[] = [
    {
      kind: "finding",
      own: "finding_result",
      wrong: { factCheckResult: "not_confirmed" },
      wrongName: "fact_check_result",
    },
    {
      kind: "fact_check",
      own: "fact_check_result",
      wrong: { verificationResult: "not_reproduced" },
      wrongName: "verification_result",
    },
    {
      kind: "verification",
      own: "verification_result",
      wrong: { findingResult: "markers_absent" },
      wrongName: "finding_result",
    },
  ];

  for (const each of cases) {
    test(`${each.kind}: missing`, () => {
      const problem = endResultProblem(end({ kind: each.kind, markers: [] }));
      expect(problem).toContain(`needs ${each.own} beside the verdict`);
      expect(problem).toContain("your attempt is still running");
    });
    test(`${each.kind}: another kind's field`, () => {
      const problem = endResultProblem(
        end({ kind: each.kind, markers: [], ...each.wrong }),
      );
      expect(problem).toContain(`its result goes in ${each.own}`);
      expect(problem).toContain(`not ${each.wrongName}`);
      expect(problem).toContain("your attempt is still running");
    });
  }

  test("the result and the verdict must agree", () => {
    expect(
      endResultProblem(
        end({
          kind: "fact_check",
          markers: [],
          verdict: "negative",
          factCheckResult: "confirmed",
        }),
      ),
    ).toContain(
      "fact_check_result 'confirmed' goes with verdict 'positive', and this call's verdict is 'negative'",
    );
    expect(
      endResultProblem(
        end({
          kind: "verification",
          markers: [],
          verdict: "inconclusive",
          verificationResult: "not_reproduced",
        }),
      ),
    ).toContain("goes with verdict 'negative'");
  });

  test("each accepted pairing, and the result it stores", () => {
    const accepted: readonly (readonly [Partial<EndResultInput>, string])[] = [
      [
        {
          kind: "fact_check",
          verdict: "positive",
          factCheckResult: "confirmed",
        },
        "confirmed",
      ],
      [
        {
          kind: "fact_check",
          verdict: "negative",
          factCheckResult: "not_confirmed",
        },
        "not_confirmed",
      ],
      [
        {
          kind: "fact_check",
          verdict: "inconclusive",
          factCheckResult: "not_confirmed",
        },
        "not_confirmed",
      ],
      [
        {
          kind: "verification",
          verdict: "positive",
          verificationResult: "reproduced",
        },
        "reproduced",
      ],
      [
        {
          kind: "verification",
          verdict: "negative",
          verificationResult: "not_reproduced",
        },
        "not_reproduced",
      ],
      [
        {
          kind: "verification",
          verdict: "inconclusive",
          verificationResult: "inconclusive",
        },
        "inconclusive",
      ],
      [
        {
          kind: "finding",
          verdict: "inconclusive",
          findingResult: "inconclusive",
          markers: MARKERS,
        },
        "inconclusive",
      ],
    ];
    for (const [over, stored] of accepted) {
      const input = end({ markers: [], ...over });
      expect(endResultProblem(input)).toBeUndefined();
      expect(endResultOf(input)).toBe(stored as never);
    }
  });

  test("an end without a verdict carries no result, and needs none", () => {
    expect(
      endResultProblem(end({ kind: "fact_check", markers: [], verdict: null })),
    ).toBeUndefined();
    expect(
      endResultProblem(
        end({
          kind: "fact_check",
          markers: [],
          verdict: null,
          factCheckResult: "not_confirmed",
        }),
      ),
    ).toContain("An end without a verdict carries no result");
  });

  test("a finding intent's positive end is 'confirmed', given or left out; any other result with it is refused (F6b)", () => {
    expect(endResultProblem(end({ verdict: "positive" }))).toBeUndefined();
    expect(endResultOf(end({ verdict: "positive" }))).toBe("confirmed");
    expect(
      endResultProblem(
        end({ verdict: "positive", findingResult: "confirmed" }),
      ),
    ).toBeUndefined();
    expect(
      endResultOf(end({ verdict: "positive", findingResult: "confirmed" })),
    ).toBe("confirmed");
    expect(
      endResultProblem(
        end({ verdict: "positive", findingResult: "markers_absent" }),
      ),
    ).toContain(
      "finding_result 'markers_absent' goes with verdict 'negative', and this call's verdict is 'positive'",
    );
    // `confirmed` goes with a positive verdict and nothing else.
    expect(
      endResultProblem(
        end({ verdict: "negative", findingResult: "confirmed" }),
      ),
    ).toContain("finding_result 'confirmed' goes with verdict 'positive'");
  });

  test("marker_results on a kind that declares no markers is refused", () => {
    expect(
      endResultProblem(
        end({
          kind: "fact_check",
          markers: [],
          verdict: "negative",
          factCheckResult: "not_confirmed",
          markerResults: [],
        }),
      ),
    ).toContain("takes no marker_results");
  });
});

describe("markers absent counts only if the negative control showed the setup worked", () => {
  const absent = (markerResults: MarkerResult[] | undefined) =>
    endResultProblem(
      end({
        findingResult: "markers_absent",
        ...(markerResults === undefined ? {} : { markerResults }),
      }),
    );

  test("accepted: no present marker seen, the absent marker seen, the control held", () => {
    expect(
      absent(results("not_observed", "observed", "observed")),
    ).toBeUndefined();
  });

  test("a control that did not hold is refused, naming precondition_unreachable", () => {
    const problem = absent(results("not_observed", "observed", "not_observed"));
    expect(problem).toContain(
      "'markers_absent' counts only when the negative control showed your setup worked, and N1 did not hold",
    );
    expect(problem).toContain(
      "verdict 'inconclusive' with finding_result 'inconclusive' and inconclusive_reason 'precondition_unreachable'",
    );
    expect(problem).toContain("your attempt is still running");
  });

  test("a control that was not checked is refused, naming the reasons that fit", () => {
    const problem = absent(results("not_observed", "observed", "not_checked"));
    expect(problem).toContain("N1 was not checked");
    expect(problem).toContain(
      "'rate_limited', 'missing_account', 'tooling_failure' or 'out_of_time'",
    );
  });

  test("a control with no result at all is refused the same way, before anything else", () => {
    // No marker_results, and one that reports every marker but the control.
    for (const given of [
      undefined,
      [
        { marker: "P1", result: "not_observed" as const },
        { marker: "A1", result: "observed" as const },
      ],
    ]) {
      const problem = absent(given);
      expect(problem).toContain("N1 has no result in marker_results");
      expect(problem).toContain("finding_result 'inconclusive'");
    }
  });

  test("every control must hold when the intent declares two", () => {
    const two = withMarkerIds([
      { kind: "present", text: "p" },
      { kind: "absent", text: "a" },
      { kind: "negative_control", text: "c1" },
      { kind: "negative_control", text: "c2" },
    ]);
    expect(
      endResultProblem(
        end({
          markers: two,
          findingResult: "markers_absent",
          markerResults: [
            { marker: "P1", result: "not_observed" },
            { marker: "A1", result: "observed" },
            { marker: "N1", result: "observed" },
            { marker: "N2", result: "not_observed" },
          ],
        }),
      ),
    ).toContain("N2 did not hold");
  });

  test("each control is asked, the first as much as the last (F5 review 1, L6)", () => {
    const two = withMarkerIds([
      { kind: "present", text: "p" },
      { kind: "absent", text: "a" },
      { kind: "negative_control", text: "c1" },
      { kind: "negative_control", text: "c2" },
    ]);
    const withControls = (
      first: MarkerResult["result"],
      second: MarkerResult["result"],
    ) =>
      endResultProblem(
        end({
          markers: two,
          findingResult: "markers_absent",
          markerResults: [
            { marker: "P1", result: "not_observed" },
            { marker: "A1", result: "observed" },
            { marker: "N1", result: first },
            { marker: "N2", result: second },
          ],
        }),
      );
    // The first failed and the last held: a rule that looks only at the last accepts it.
    expect(withControls("not_observed", "observed")).toContain(
      "N1 did not hold",
    );
    expect(withControls("not_checked", "observed")).toContain(
      "N1 was not checked",
    );
    expect(withControls("observed", "not_observed")).toContain(
      "N2 did not hold",
    );
    expect(withControls("observed", "observed")).toBeUndefined();
  });

  test("a marker the worker left out is asked for, by name: every declared marker needs a result (F5 review 1, L6)", () => {
    // The control held; the present marker has no entry at all.
    const noPresent = absent([
      { marker: "A1", result: "observed" },
      { marker: "N1", result: "observed" },
    ]);
    expect(noPresent).toContain(
      "finding_result 'markers_absent' needs a result for every declared marker, and marker_results has none for P1.",
    );
    expect(noPresent).toContain("your attempt is still running");
    // Nor the absent marker.
    expect(
      absent([
        { marker: "P1", result: "not_observed" },
        { marker: "N1", result: "observed" },
      ]),
    ).toContain("marker_results has none for A1.");
    // Both left out: both named.
    expect(absent([{ marker: "N1", result: "observed" }])).toContain(
      "marker_results has none for P1, A1.",
    );
  });

  test("markers absent goes with a negative verdict only: with inconclusive or positive it is refused, naming the pairs (F5 review 1, L6)", () => {
    for (const verdict of ["inconclusive", "positive"] as const) {
      const problem = endResultProblem(
        end({
          verdict,
          findingResult: "markers_absent",
          markerResults: results("not_observed", "observed", "observed"),
        }),
      );
      expect(problem).toContain(
        `finding_result 'markers_absent' goes with verdict 'negative', and this call's verdict is '${verdict}'.`,
      );
      expect(problem).toContain("your attempt is still running");
    }
  });

  test("a present marker that was seen is not markers absent: record it and carry on", () => {
    const problem = absent(results("observed", "observed", "observed"));
    expect(problem).toContain("you reported P1 observed");
    expect(problem).toContain("record_observation as a positive");
  });

  test("a present marker left unchecked, or an absent marker not seen, is not markers absent", () => {
    expect(absent(results("not_checked", "observed", "observed"))).toContain(
      "P1 was not checked",
    );
    expect(
      absent(results("not_observed", "not_observed", "observed")),
    ).toContain("A1 is not_observed");
  });

  test("a marker the intent does not declare, or one listed twice, is refused naming the markers", () => {
    expect(
      absent([
        ...results("not_observed", "observed", "observed"),
        { marker: "P9", result: "observed" },
      ]),
    ).toContain("'P9', which is not a marker of intent int_7");
    expect(
      absent([
        ...results("not_observed", "observed", "observed"),
        { marker: "A1", result: "observed" },
      ]),
    ).toContain("lists A1 twice");
  });

  test("an inconclusive finding result needs no passing control", () => {
    expect(
      endResultProblem(
        end({
          verdict: "inconclusive",
          findingResult: "inconclusive",
          markerResults: results("not_checked", "not_checked", "not_observed"),
        }),
      ),
    ).toBeUndefined();
  });
});

describe("no refusal about a result reads as 'end now'", () => {
  test("the detector itself knows an end-now sentence from a carry-on one", () => {
    expect(readsAsEndNow("End your attempt now.")).toBe(true);
    expect(readsAsEndNow("Stop and report now.")).toBe(true);
    expect(readsAsEndNow("Call end_attempt.")).toBe(true);
    expect(readsAsEndNow("You must end the attempt.")).toBe(true);
    expect(
      readsAsEndNow(
        "When you have finished testing, call end_attempt with your verdict only.",
      ),
    ).toBe(false);
  });

  test("every sentence the rules can produce, for every kind, leaves the attempt running in words", () => {
    const kinds: readonly IntentKind[] = [
      "exploration",
      "finding",
      "fact_check",
      "verification",
    ];
    const verdicts = ["positive", "negative", "inconclusive", null] as const;
    const fields: readonly Partial<EndResultInput>[] = [
      {},
      { findingResult: "markers_absent" },
      { findingResult: "inconclusive" },
      { factCheckResult: "confirmed" },
      { factCheckResult: "not_confirmed" },
      { verificationResult: "reproduced" },
      { verificationResult: "not_reproduced" },
      { verificationResult: "inconclusive" },
      { findingResult: "markers_absent", factCheckResult: "confirmed" },
    ];
    const values = ["observed", "not_observed", "not_checked"] as const;
    const markerSets: (MarkerResult[] | undefined)[] = [
      undefined,
      [],
      [{ marker: "P9", result: "observed" }],
      [
        { marker: "P1", result: "observed" },
        { marker: "P1", result: "observed" },
      ],
    ];
    for (const present of values)
      for (const absent of values)
        for (const control of values)
          markerSets.push(results(present, absent, control));
    const seen = new Set<string>();
    for (const kind of kinds)
      for (const verdict of verdicts)
        for (const field of fields)
          for (const markerResults of markerSets) {
            const problem = endResultProblem(
              end({
                kind,
                verdict,
                markers: kind === "finding" ? MARKERS : [],
                ...field,
                ...(markerResults === undefined ? {} : { markerResults }),
              }),
            );
            if (problem !== undefined) seen.add(problem);
          }
    // Every rule was reached, not one sentence many times.
    expect(seen.size).toBeGreaterThan(20);
    for (const problem of seen) {
      expect({ problem, endNow: readsAsEndNow(problem) }).toEqual({
        problem,
        endNow: false,
      });
      // The exploration sentence is the agreed one, word for word; every other says the
      // attempt is still running.
      if (!problem.includes("is an exploration intent"))
        expect(problem).toContain("your attempt is still running");
    }
  });

  test("an end with no verdict carries no marker results either: what a worker saw of the markers goes with a verdict (F5 review 1, L3)", () => {
    const base = {
      intentId: "int_1",
      kind: "finding" as const,
      verdict: null,
      markers: MARKERS,
    };
    expect(endResultProblem(base)).toBeUndefined();
    expect(endResultProblem({ ...base, markerResults: [] })).toBeUndefined();
    const problem = endResultProblem({
      ...base,
      markerResults: [{ marker: "N1", result: "observed" }],
    });
    expect(problem).toBe(
      "An end without a verdict carries no result, and marker_results was given with no verdict. Nothing was recorded and your attempt is still running. Give the verdict your evidence supports together with finding_result and marker_results, or leave marker_results out while your goal winds down and say what you saw of each marker in handoff_summary.",
    );
    expect(readsAsEndNow(problem ?? "")).toBe(false);
  });

  test("a dismissed result is told the statement is fixed, and what a statement shown only in part comes to (F5 review 1, F2)", () => {
    const reason =
      "No cited request shows enforcement; rescope the claim to documentation only.";
    // The whole sentence, pinned: a triager's own invitation to rescope is answered in it.
    expect(
      resultDismissedDetail({ kind: "fact_check", reason, dismissal: 1 }),
    ).toBe(
      `The triager dismissed this result (dismissal 1 of 3): ${reason} Your attempt was NOT ended and is still running, and nothing was recorded. The statement is fixed: you cannot change, narrow or rescope it, whatever the reason above says, and your own reason does not change what is checked. A statement your requests show only in part is not confirmed: that is fact_check_result 'not_confirmed' with verdict 'negative', or with verdict 'inconclusive' when you could not decide. If other requests show the whole of it, record them with record_observation as a positive, citing them, then call end_attempt with fact_check_result again under a new operation_id: it is then checked again, over every request you cite. Sent again over the same requests alone, it is refused without a check.`,
    );
    expect(
      resultDismissedDetail({ kind: "verification", reason, dismissal: 2 }),
    ).toBe(
      `The triager dismissed this result (dismissal 2 of 3): ${reason} Your attempt was NOT ended and is still running, and nothing was recorded. What you were asked to reproduce is fixed: you cannot change, narrow or rescope it, whatever the reason above says, and your own reason does not change what is checked. Requests that reproduce it only in part do not reproduce it: that is verification_result 'not_reproduced' with verdict 'negative', or 'inconclusive' with verdict 'inconclusive' when you could not decide. If other requests show the whole of it, record them with record_observation as a positive, citing them, then call end_attempt with verification_result again under a new operation_id: it is then checked again, over every request you cite. Sent again over the same requests alone, it is refused without a check.`,
    );
    for (const kind of ["fact_check", "verification"] as const) {
      // The third keeps the rule too, and so does the refusal of the same requests again.
      expect(resultDismissedDetail({ kind, reason, dismissal: 3 })).toContain(
        fixedStatementRule(kind),
      );
      const same = resultSameEvidenceRefusal(kind);
      expect(same).toContain(
        "The triager already dismissed this result over the requests cited now, and you have recorded no new one since, so it is not checked again: another reason does not change what those requests show.",
      );
      expect(same).toContain(
        "Nothing was recorded and your attempt is still running.",
      );
      expect(same).toContain(fixedStatementRule(kind));
      expect(readsAsEndNow(same)).toBe(false);
      // No sentence of bit's own tells the worker it may rescope.
      for (const text of [
        same,
        fixedStatementRule(kind),
        resultStrikesRefusal(kind),
      ])
        expect(text).not.toMatch(
          /\b(you (can|may) rescope|rescope the claim)\b/i,
        );
    }
    expect(END_ATTEMPT_RESULT_LINES.join(" ")).toContain(
      "your reason cannot narrow it",
    );
  });

  test("end_attempt's own description allows what bit allows: a Positive end on the intent's accepted report, whoever submitted it and with no positive observation of this attempt (F6c fix 1, n2)", () => {
    const result = END_ATTEMPT_RESULT_LINES.join(" ").replace(/\s+/gu, " ");
    expect(result).toContain(
      "taken only once a report of your intent was accepted (submit_report, then await_report_verdict) — yours, or the one bit told you was accepted",
    );
    expect(result).not.toContain("a report of this attempt was accepted");
    const description = END_ATTEMPT_DESCRIPTION.replace(/\s+/gu, " ");
    expect(description).toContain(
      "On a finding intent it needs an accepted report of the intent instead, and that report is enough: you may end positive on it with no positive observation of this attempt.",
    );
  });

  test("a triager's dismissal of a result says the attempt was not ended, each time", () => {
    for (const kind of ["fact_check", "verification"] as const)
      for (const dismissal of [1, 2, 3]) {
        const detail = resultDismissedDetail({
          kind,
          reason: "Request 12 was sent by bob, not alice.",
          dismissal,
        });
        expect(detail).toContain("Request 12 was sent by bob, not alice.");
        expect(detail).toContain(`dismissal ${String(dismissal)} of 3`);
        expect(detail).toContain(
          "Your attempt was NOT ended and is still running",
        );
        expect(readsAsEndNow(detail)).toBe(false);
        if (dismissal === 3)
          expect(detail).toContain("inconclusive_reason 'triage_dismissed'");
        else expect(detail).toContain("under a new operation_id");
      }
    expect(readsAsEndNow(resultStrikesRefusal("fact_check"))).toBe(false);
    expect(resultStrikesRefusal("verification")).toContain(
      "verification_result 'inconclusive'",
    );
  });

  test("the tool's own description of the result fields does not either", () => {
    expect(readsAsEndNow(END_ATTEMPT_RESULT_LINES.join(" "))).toBe(false);
  });
});

describe("a settled intent reads in its kind's own words", () => {
  const view = (
    state: Parameters<typeof intentResultPhrase>[1]["state"],
    workers = 0,
    reason?: "rate_limited",
  ) => ({
    state,
    workers,
    observationIds: [],
    ...(reason === undefined ? {} : { inconclusiveReason: reason }),
  });

  test("a finding intent: not confirmed with its worker count, never negative", () => {
    expect(intentResultPhrase("finding", view("not_confirmed", 2))).toBe(
      "not confirmed · markers absent · 2 workers",
    );
    expect(intentResultPhrase("finding", view("not_confirmed", 1))).toBe(
      "not confirmed · markers absent · 1 worker",
    );
    expect(
      intentResultPhrase("finding", view("inconclusive", 1, "rate_limited")),
    ).toBe("inconclusive · rate-limited · 1 worker");
    expect(intentResultPhrase("finding", view("confirmed"))).toBe("confirmed");
    expect(intentResultPhrase("finding", view("open"))).toBe("open");
    expect(intentResultPhrase("finding", view("triage_pending"))).toBe(
      "triage pending",
    );
    expect(intentResultPhrase("finding", view("withdrawn"))).toBe("withdrawn");
  });

  test("a fact check and a verification", () => {
    expect(intentResultPhrase("fact_check", view("not_confirmed", 1))).toBe(
      "checked: not confirmed · 1 worker",
    );
    expect(intentResultPhrase("fact_check", view("confirmed"))).toBe(
      "confirmed",
    );
    expect(intentResultPhrase("verification", view("confirmed"))).toBe(
      "reproduced",
    );
    expect(intentResultPhrase("verification", view("not_confirmed", 3))).toBe(
      "not reproduced · 3 workers",
    );
  });
});
