/**
 * What a worker is told about its intent's kind (findings loop F5): the section that
 * travels inside the intent's question, so no brief file can drop it.
 */
import { describe, expect, test } from "bun:test";

import { withMarkerIds } from "@bit/contracts";

import {
  CONTESTED_EARLIER_HEADING,
  CONTESTED_HEADING,
  HANDOFF_BRIEF,
  RESUME_AFTER_PAUSE_BRIEF,
  WORKER_BRIEF,
  WORKER_END_PROTOCOL,
  findingRerunNote,
  handoffMessage,
  intentKindSection,
  resumeAfterPauseBriefText,
  resumeAfterPauseValues,
  text,
  withContested,
  withIntentKind,
  workerBriefText,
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
    // A positive end rests on an accepted report (F6b), and reports the markers too, so
    // the page can show what was seen.
    expect(section).toContain(
      "A finding intent is confirmed only by a report bit's reviewer accepted",
    );
    expect(section).toContain(
      'accepted: end with verdict "positive" — finding_result "confirmed", or left out — and marker_results as your report gave them.',
    );
    expect(section).toContain(
      "A positive end is refused until a report is accepted.",
    );
    expect(section).toContain('finding_result "markers_absent"');
    expect(section).toContain(
      'bit accepts it only when every negative control is "observed"',
    );
    expect(section).toContain('finding_result "inconclusive"');
    // Markers absent rests on stored requests (F5 review 1, L7): said before the refusal.
    expect(section).toContain(
      'It also needs an observation of this attempt that cites a stored request: record what you saw of the markers and the control with record_observation first, outcome "negative", listing the requests.',
    );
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

  test("a finding intent whose observations reached something is told what, and that the finding stays on the in-scope endpoint; one without says nothing of it (round contexts3)", () => {
    const base = {
      intentId: "int_7",
      kind: "finding" as const,
      markers: MARKERS,
      linkedIntentIds: ["int_a"],
    };
    const without = intentKindSection(base);
    expect(intentKindSection({ ...base, reached: [] })).toBe(without);
    expect(without).not.toContain("reached through");
    const line =
      'ctx_1 · internal_service "print room" · 127.0.0.1:4310 · observed · impact demonstrated · through POST lab.test:80/api/previews · there: GET /tags/{id} · obs_1 (impact)';
    const section = intentKindSection({ ...base, reached: [line] });
    expect(section).toContain(
      [
        "- int_a",
        "",
        "What the observations behind this claim reached through an in-scope endpoint, as they alone show it now:",
        `- ${line}`,
        "The finding stays on the in-scope endpoint: name that as where the bug is, and what was reached through it as the finding's impact, only as far as it was shown. What lies behind the endpoint is not a finding of its own.",
        "",
      ].join("\n"),
    );
    // Any other kind has no report, so nothing is said there.
    expect(
      intentKindSection({
        intentId: "int_8",
        kind: "verification",
        reached: [line],
      }),
    ).toBe(intentKindSection({ intentId: "int_8", kind: "verification" }));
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

  test("a worker that follows a markers-absent end is told, inside the question, that it is a claim to check and to re-run the markers — where no brief file can drop it (F5 review 1, L4)", () => {
    const one =
      "A worker before you reported these markers absent. That is a claim to check, not a result: re-run every marker and the negative control yourself, with your own requests, and report what you see — whether or not it agrees with its summary. This holds even where this brief tells you not to repeat what an earlier worker tried: on a finding intent the markers are re-run by every worker.";
    expect(findingRerunNote(1)).toBe(one);
    expect(findingRerunNote(2)).toStartWith(
      "2 workers before you reported these markers absent.",
    );
    expect(findingRerunNote(2)).toContain("agrees with their summary");
    const intent = {
      intentId: "int_7",
      kind: "finding" as const,
      markers: MARKERS,
      linkedIntentIds: ["int_a"],
    };
    // A first worker is told nothing of it.
    expect(intentKindSection(intent)).not.toContain("reported these markers");
    expect(intentKindSection({ ...intent, reportedAbsent: 0 })).toBe(
      intentKindSection(intent),
    );
    const section = intentKindSection({ ...intent, reportedAbsent: 1 });
    expect(section).toContain(one);
    // After the markers, before how it ends.
    expect(section.indexOf("Markers:")).toBeLessThan(section.indexOf(one));
    expect(section.indexOf(one)).toBeLessThan(
      section.indexOf("How it ends, with end_attempt."),
    );
    // Only a finding intent has markers to re-run.
    expect(
      intentKindSection({
        intentId: "int_c",
        kind: "fact_check",
        statement: "S.",
        reportedAbsent: 3,
      }),
    ).not.toContain("reported these markers");

    // A handoff that leaves the summary out — any optional variable an operator's file
    // may drop — still carries it: it is in the intent's own text.
    const thesis = withIntentKind("GET /invoices/{id} returns any invoice.", {
      ...intent,
      reportedAbsent: 1,
    });
    const minimal = handoffMessage(
      [text("Take over.\n\n{{ V.intent_thesis }}\n")],
      {
        thesis,
        conditions: "",
        attemptNumber: 1,
        attemptId: "att-1",
        outcome: "negative",
        summary: "Checked P1 and A1; all absent.",
        lastRequests: "",
      },
    );
    expect(minimal).toContain(one);
    expect(minimal).not.toContain("Checked P1 and A1");
    // The stock handoff no longer says the opposite a few lines below.
    const stock = handoffMessage(HANDOFF_BRIEF, {
      thesis,
      conditions: "",
      attemptNumber: 1,
      attemptId: "att-1",
      outcome: "negative",
      summary: "Checked P1 and A1; all absent.",
      lastRequests: "",
    });
    expect(stock).toContain(
      "Don't repeat what it tried, except where the\nintent above asks you to re-run something yourself.",
    );
    expect(stock).not.toContain("Don't repeat what it tried. ");
    // And the summary is handed on as the worker wrote it, with nothing appended.
    expect(stock).toContain(
      "What the last worker tried and saw:\nChecked P1 and A1; all absent.\n",
    );
  });

  test("a handoff's contested observations travel inside the intent's text: a file that leaves the summary out still carries them (F5 review 2, L4)", () => {
    const thesis = withIntentKind("Read the limits route.", {
      intentId: "int_c",
      kind: "fact_check",
      statement: "The route documents 30 a minute, and enforces it.",
    });
    const contested =
      '- An observation attempt 1 recorded (obs_1: "The route documents 30 a minute.") is contested by its attempt\'s result check: the triager dismissed the result attempt 1 ended with over a request it cites — 185 shows it documented, not enforced. It still stands as an observation; check it yourself before you build on it.';
    const input = {
      thesis,
      conditions: "",
      attemptNumber: 1,
      attemptId: "att-1",
      outcome: "negative" as const,
      summary: "Read the route; enforcement not shown.",
      contested,
      lastRequests: "",
    };
    // An operator's file with no summary, no last requests, nothing optional.
    const minimal = handoffMessage(
      [text("Take over.\n\n{{ V.intent_thesis }}\n")],
      input,
    );
    expect(minimal).not.toContain("Read the route; enforcement not shown.");
    expect(minimal).toContain(
      `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_HEADING}\n${contested}\n`,
    );
    // The stock handoff: after the intent, and the summary is the worker's own words with
    // nothing appended.
    const stock = handoffMessage(HANDOFF_BRIEF, input);
    expect(stock).toContain(
      `${CONTESTED_HEADING}\n${contested}\n\nIts conditions:`,
    );
    expect(stock).toContain(
      "What the last worker tried and saw:\nRead the route; enforcement not shown.\n\nIts last requests:",
    );
    // A handoff with nothing contested says nothing of it.
    expect(
      handoffMessage(HANDOFF_BRIEF, { ...input, contested: undefined }),
    ).not.toContain("CONTESTED OBSERVATIONS");
    expect(withContested(thesis, undefined)).toBe(thesis);
    expect(withContested(thesis, "  ")).toBe(thesis);
  });

  test("a resume after a pause carries the contested observations as a handoff does: in the intent's text, whatever the file keeps (F5 review 3, L3)", () => {
    const thesis = withIntentKind("Read the limits route.", {
      intentId: "int_c",
      kind: "fact_check",
      statement: "The route documents 30 a minute, and enforces it.",
    });
    const contested =
      '- An observation attempt 1 recorded (obs_1: "The route documents 30 a minute.") is contested by its attempt\'s result check: the triager dismissed the result attempt 1 ended with over a request it cites — 185 shows it documented, not enforced. It still stands as an observation; check it yourself before you build on it.';
    const input = {
      thesis,
      conditions: "",
      attemptNumber: 1,
      attemptId: "att-1",
      outcome: "negative" as const,
      summary: "Read the route; was asked to wind down before the 40 requests.",
      contested,
      lastRequests: "",
      woundDown: true,
    };
    // The values: the intent's text ends with bit's note, under the handoff's heading.
    const thesisOf = (values: { readonly variables: object }) =>
      (values.variables as Record<string, string>)["intent_thesis"];
    expect(thesisOf(resumeAfterPauseValues(input))).toBe(
      `${thesis}\n\n${CONTESTED_HEADING}\n${contested}`,
    );
    // The stock brief: after the intent, before its conditions; the summary is untouched.
    const stock = resumeAfterPauseBriefText(RESUME_AFTER_PAUSE_BRIEF, input);
    expect(stock).toContain(
      `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_HEADING}\n${contested}\n\nIts conditions:`,
    );
    expect(stock).toContain(
      "What the attempt before you tried and saw:\nRead the route; was asked to wind down before the 40 requests.\n\nIts last requests:",
    );
    // An operator's file with nothing optional still carries it.
    const minimal = resumeAfterPauseBriefText(
      [text("Carry on.\n\n{{ V.intent_thesis }}\n")],
      input,
    );
    expect(minimal).toBe(
      `Carry on.\n\n${thesis}\n\n${CONTESTED_HEADING}\n${contested}\n`,
    );
    // A resume with nothing contested says nothing of it.
    expect(
      resumeAfterPauseBriefText(RESUME_AFTER_PAUSE_BRIEF, {
        ...input,
        contested: undefined,
      }),
    ).not.toContain("CONTESTED OBSERVATIONS");
    expect(
      thesisOf(resumeAfterPauseValues({ ...input, contested: undefined })),
    ).toBe(thesis);
  });

  test("a worker started with no handoff is told the intent's contested observations too, in the intent's question and only when there are any (F5 review 3, L2)", () => {
    const question = withIntentKind("Read the limits route.", {
      intentId: "int_c",
      kind: "fact_check",
      statement: "The route documents 30 a minute, and enforces it.",
    });
    const contested =
      '- An observation attempt 1 recorded (obs_1: "The route documents 30 a minute.") is contested by its attempt\'s result check: the triager dismissed the result attempt 1 ended with over a request it cites — 185 shows it documented, not enforced. It still stands as an observation; check it yourself before you build on it.';
    // Its own heading: there is no "worker before you" for a run from the first worker.
    expect(CONTESTED_EARLIER_HEADING).not.toBe(CONTESTED_HEADING);
    expect(
      workerBriefValues({ question, contested }).variables.intent_question,
    ).toBe(`${question}\n\n${CONTESTED_EARLIER_HEADING}\n${contested}`);
    // The stock brief ends with the question, and so with the note.
    const stock = workerBriefText(WORKER_BRIEF, { question, contested });
    expect(
      stock.endsWith(
        `an observation is knowledge, and the result goes in end_attempt.\n\n${CONTESTED_EARLIER_HEADING}\n${contested}`,
      ),
    ).toBe(true);
    // A file that keeps only the question keeps the note.
    expect(
      workerBriefText([text("{{ V.intent_question }}\n")], {
        question,
        contested,
      }),
    ).toBe(`${question}\n\n${CONTESTED_EARLIER_HEADING}\n${contested}\n`);
    // None contested: the brief is what it always was.
    for (const none of [undefined, "", "  "]) {
      expect(
        workerBriefValues({ question, contested: none }).variables
          .intent_question,
      ).toBe(question);
      expect(workerBriefText(WORKER_BRIEF, { question, contested: none })).toBe(
        workerBriefText(WORKER_BRIEF, { question }),
      );
    }
    expect(workerBriefText(WORKER_BRIEF, { question })).not.toContain(
      "CONTESTED OBSERVATIONS",
    );
  });

  test("a fact check's worker is told the statement is fixed, and what shown only in part comes to (F5 review 1, F2)", () => {
    const fact = intentKindSection({
      intentId: "int_c",
      kind: "fact_check",
      statement: "The limit is 30 a minute, and enforced.",
    });
    expect(fact).toContain(
      "The statement is fixed: you cannot change, narrow or rescope it, in your reason or anywhere else. If your requests show only part of it, it is not confirmed.",
    );
    expect(
      intentKindSection({ intentId: "int_v", kind: "verification" }),
    ).toContain(
      "What you were asked to reproduce is fixed: reproduced only in part, it is not reproduced.",
    );
  });

  test("the worker's protocol says where a result goes, and that an exploration intent takes none", () => {
    expect(WORKER_END_PROTOCOL).toContain(
      "finding_result, fact_check_result or",
    );
    expect(WORKER_END_PROTOCOL).toContain("An exploration intent takes no");
  });
});
