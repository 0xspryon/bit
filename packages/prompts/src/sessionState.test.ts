/**
 * What bit can say again to a session (findings loop PC): the registry of contributors, the
 * state part of a worker's brief read from the same registry, and the one message bit sends
 * after a compaction.
 */
import { describe, expect, test } from "bun:test";

import { withMarkerIds } from "@bit/contracts";

import { briefTemplate } from "./briefFiles";
import { afterCompactionMessage, builtInBrief } from "./catalogue";
import { factsBlock } from "./facts";
import {
  AFTER_COMPACTION_BRIEF,
  CONTESTED_HEADING,
  CONTESTED_NOW_HEADING,
  HAND_OFF_HEADING,
  PULLED_READS_LINE,
  SESSION_STATE_CONTRIBUTORS,
  TASK_UNCHANGED_LINE,
  afterCompactionCountOf,
  afterCompactionHeader,
  handOffRequest,
  intentKindSection,
  isAfterCompaction,
  sessionStateBlocks,
  sessionStateText,
  withContested,
  withIntentKind,
  type SessionState,
} from "./sessionState";
import { bitMessagePieces, isBitOnlyKind } from "./tag";

const MARKERS = withMarkerIds([
  { kind: "present", text: "the body holds account B's invoice" },
  { kind: "absent", text: "the response is 403 or 404" },
  { kind: "negative_control", text: "alice reads her own invoice" },
]);

const QUESTION = "GET /invoices/{id} returns any account's invoice.";

const FINDING: SessionState = {
  role: "worker",
  attemptId: "att-31",
  question: QUESTION,
  kind: {
    intentId: "int-8",
    kind: "finding",
    markers: MARKERS,
    linkedIntentIds: ["int-a"],
  },
  skills: ["idor-checks"],
};

const TEMPLATE = briefTemplate("after-compaction", undefined);

describe("the registry", () => {
  test("its contributors, in the order they speak, and the moments each speaks at", () => {
    expect(
      SESSION_STATE_CONTRIBUTORS.map((each) => [each.id, each.at.join("+")]),
    ).toEqual([
      ["wind-down", "after-compaction"],
      ["question", "brief+after-compaction"],
      ["kind", "brief+after-compaction"],
      ["ending", "brief+after-compaction"],
      ["contested", "brief+after-compaction"],
      ["dismissed", "after-compaction"],
      ["skills", "after-compaction"],
      // A worker that pulls its observations (surface tree ST2).
      ["reads", "after-compaction"],
      // A worker whose constraints changed since its attempt started (surface tree ST3b-2).
      ["constraints", "after-compaction"],
      ["task", "after-compaction"],
      ["facts", "after-compaction"],
    ]);
  });

  test("a contributor with nothing to say gives no lines, and a session nothing is held for gives no text", () => {
    expect(sessionStateBlocks({ role: "worker" }, "after-compaction")).toEqual(
      [],
    );
    expect(sessionStateText({ role: "goal-agent" }, "after-compaction")).toBe(
      "",
    );
    // Blank is nothing: no heading over an empty note.
    expect(
      sessionStateText(
        {
          role: "worker",
          contested: { lines: "  " },
          dismissed: "",
          skills: [],
        },
        "after-compaction",
      ),
    ).toBe("");
  });

  test("the state part of a worker's brief is the registry read at the brief moment: the question, the kind's section and the contested note, as before", () => {
    const kind = FINDING.kind!;
    // The three builders a brief uses are the registry, and say what they always said.
    expect(withIntentKind(QUESTION, kind)).toBe(
      sessionStateText({ role: "worker", question: QUESTION, kind }, "brief"),
    );
    expect(withIntentKind(QUESTION, kind)).toBe(
      `${QUESTION}\n\n${intentKindSection(kind)}`,
    );
    expect(withContested("The intent's text.", "- one line")).toBe(
      `The intent's text.\n\n${CONTESTED_HEADING}\n- one line`,
    );
    // Nothing is added to an exploration intent, or to a handoff with nothing contested.
    expect(
      withIntentKind(QUESTION, { intentId: "int-1", kind: "exploration" }),
    ).toBe(QUESTION);
    expect(withContested("The intent's text.", undefined)).toBe(
      "The intent's text.",
    );
    // A brief never carries what only exists mid-run.
    const brief = sessionStateText(
      {
        ...FINDING,
        windDown: { why: "paused" },
        dismissed: "- a dismissed claim",
      },
      "brief",
    );
    expect(brief).not.toContain("WIND-DOWN");
    expect(brief).not.toContain("a dismissed claim");
    expect(brief).not.toContain("Skills for this intent");
  });
});

describe("what a worker is told after a compaction", () => {
  test("a finding intent: the question word for word under its intent and attempt, the markers verbatim, the exact shape of its end, then the skills", () => {
    const state = sessionStateText(FINDING, "after-compaction");
    expect(state).toStartWith(
      `YOUR INTENT (int-8), which you are working as attempt att-31. Its question, word for word:\n${QUESTION}\n\nTHIS IS A FINDING INTENT (int-8).`,
    );
    expect(state).toContain(
      "- P1 (present): the body holds account B's invoice",
    );
    expect(state).toContain("- A1 (absent): the response is 403 or 404");
    expect(state).toContain(
      "- N1 (negative control): alice reads her own invoice",
    );
    expect(state).toContain("- int-a");
    expect(state).toContain('finding_result "markers_absent"');
    // Last: the skills, then the one line on its task (PC review 1, PC-6) — which says
    // where the task, its scope and its rules are, and copies none of them.
    expect(state).toEndWith(
      `Skills for this intent: idor-checks. Open one when you are about to do what it describes.\n\n${TASK_UNCHANGED_LINE}`,
    );
    expect(TASK_UNCHANGED_LINE).toBe(
      "Your task, its scope and its rules are unchanged; read them again with bit_read_task.",
    );
  });

  test("the task line is a worker attempt's alone: a goal agent's message has none, and a brief never carries it (PC-6)", () => {
    expect(
      sessionStateText(
        { role: "goal-agent", facts: "<facts>one</facts>" },
        "after-compaction",
      ),
    ).not.toContain("bit_read_task");
    expect(sessionStateText(FINDING, "brief")).not.toContain("bit_read_task");
    // A session nothing else is held for still gets it, with its attempt.
    expect(
      sessionStateText(
        { role: "worker", attemptId: "att-1" },
        "after-compaction",
      ),
    ).toBe(TASK_UNCHANGED_LINE);
  });

  test("a worker that pulls its observations is told its reads may be gone, in one line before the task line, after a compaction only; one that does not is told nothing of reads (surface tree ST2)", () => {
    expect(PULLED_READS_LINE).toBe(
      "Your earlier reads may be gone; read your intent's nodes again without a cursor. read_intent(your intent id) lists them, and while it lists none there is nothing to read.",
    );
    expect(
      sessionStateText(
        { role: "worker", attemptId: "att-1", pulledReads: true },
        "after-compaction",
      ),
    ).toBe(`${PULLED_READS_LINE}\n\n${TASK_UNCHANGED_LINE}`);
    for (const pulledReads of [false, undefined])
      expect(
        sessionStateText(
          { role: "worker", attemptId: "att-1", pulledReads },
          "after-compaction",
        ),
      ).toBe(TASK_UNCHANGED_LINE);
    // Not a brief's, and not a goal agent's.
    expect(
      sessionStateText({ ...FINDING, pulledReads: true }, "brief"),
    ).not.toContain(PULLED_READS_LINE);
    expect(
      sessionStateText(
        { role: "goal-agent", pulledReads: true },
        "after-compaction",
      ),
    ).toBe("");
    expect(
      SESSION_STATE_CONTRIBUTORS.find((each) => each.id === "reads")?.at,
    ).toEqual(["after-compaction"]);
  });

  test("a worker that is being asked to stop is not sent back to its reads: not while a wind-down is in progress, and not in the message that carries the hand-off request (ST2 review 1, N5)", () => {
    const pulled: SessionState = {
      role: "worker",
      attemptId: "att-1",
      pulledReads: true,
    };
    // Winding down: told to start nothing new, and nothing about reads.
    const winding = sessionStateText(
      { ...pulled, windDown: { why: "compactions" } },
      "after-compaction",
    );
    expect(winding).toContain("A WIND-DOWN IS IN PROGRESS.");
    expect(winding).toContain("Start nothing new.");
    expect(winding).not.toContain(PULLED_READS_LINE);

    // An ordinary compaction says it; the one that asks for the hand-off does not, and
    // keeps everything else the state says.
    const ordinary = afterCompactionMessage(TEMPLATE, {
      session: { ...FINDING, pulledReads: true },
      count: 2,
      resendState: true,
    });
    expect(ordinary.split(PULLED_READS_LINE)).toHaveLength(2);
    const handOff = afterCompactionMessage(TEMPLATE, {
      session: { ...FINDING, pulledReads: true },
      count: 3,
      resendState: true,
      handOff: true,
    });
    expect(handOff).not.toContain(PULLED_READS_LINE);
    expect(handOff).toContain(HAND_OFF_HEADING);
    expect(handOff).toContain("Start nothing new.");
    expect(handOff).toContain("YOUR INTENT (int-8)");
    expect(handOff).toContain(TASK_UNCHANGED_LINE);
    // Apart from the header's count, the request and that one line, the two are the same.
    expect(
      handOff
        .replace(`\n\n${handOffRequest({ count: 3, kind: "finding" })}`, "")
        .replace("(compaction 3 of", "(compaction 2 of"),
    ).toBe(ordinary.replace(`${PULLED_READS_LINE}\n\n`, ""));
  });

  test("an exploration intent has no kind section, so how it ends is said in a line of its own — after a compaction only", () => {
    const session: SessionState = {
      role: "worker",
      attemptId: "att-1",
      question: "Can SAVE10 be redeemed twice?",
      kind: { intentId: "int-1", kind: "exploration" },
    };
    expect(sessionStateText(session, "after-compaction")).toBe(
      "YOUR INTENT (int-1), which you are working as attempt att-1. Its question, word for word:\nCan SAVE10 be redeemed twice?\n\nHow it ends: this is an exploration intent, which takes no result. End it with end_attempt as your instructions say (ENDING YOUR ATTEMPT): a verdict, your reason and, unless the verdict is positive, a handoff summary.\n\nYour task, its scope and its rules are unchanged; read them again with bit_read_task.",
    );
    expect(sessionStateText(session, "brief")).toBe(
      "Can SAVE10 be redeemed twice?",
    );
  });

  test("a wind-down in progress comes first and says its clock did not restart; the contested note and the dismissed claims follow the intent", () => {
    const state = sessionStateText(
      {
        ...FINDING,
        windDown: { why: "paused" },
        contested: {
          lines: "- An observation is contested.",
          heading: CONTESTED_NOW_HEADING,
        },
        dismissed: "- attempt 1's positive was dismissed by the triager.",
      },
      "after-compaction",
    );
    expect(state).toStartWith(
      "A WIND-DOWN IS IN PROGRESS. The operator paused this goal before this compaction, and you were asked to wrap up; that still holds, and its clock did not restart.",
    );
    const order = [
      "A WIND-DOWN IS IN PROGRESS",
      "YOUR INTENT (int-8)",
      "THIS IS A FINDING INTENT",
      "How it ends, with end_attempt:",
      `${CONTESTED_NOW_HEADING}\n- An observation is contested.`,
      "What an attempt of this intent claimed and no longer stands, whatever a summary says:\n- attempt 1's positive was dismissed by the triager.",
      "Skills for this intent",
    ].map((part) => state.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each reason a wind-down has, in its own words.
    for (const [why, words] of [
      ["ended", "The operator ended this goal"],
      ["completed", "This goal was completed"],
      [
        "compactions",
        "bit asked this attempt to hand off after its compactions",
      ],
    ] as const)
      expect(
        sessionStateText(
          { role: "worker", windDown: { why } },
          "after-compaction",
        ),
      ).toContain(words);
  });

  test("a goal agent is told the facts and nothing of a worker's; a worker is told only what changed (surface tree ST4)", () => {
    const facts = factsBlock([
      {
        id: "f1",
        body: "Use account alice.",
        nodePath: null,
        contradicted: null,
      },
      {
        id: "f2",
        body: "Coupons are per account.",
        nodePath: null,
        contradicted: null,
      },
    ]);
    const state = sessionStateText(
      { role: "goal-agent", facts },
      "after-compaction",
    );
    expect(state).toBe(
      `The operator's approved facts about this target, as they stand now. This list replaces every earlier one, the one in your system prompt included:\n\n${facts}`,
    );
    expect(
      sessionStateText({ role: "worker", facts }, "after-compaction"),
    ).toBe("");
    const changed = sessionStateText(
      {
        role: "worker",
        factChanges: ["No longer applies to you:", "- [f1] x"],
      },
      "after-compaction",
    );
    expect(changed).toContain("Your facts changed since your attempt started");
    expect(changed).toContain("- [f1] x");
  });
});

describe("the message after a compaction", () => {
  test("bit's first line, then the file's text round the state, in a bit-only tag of its own", () => {
    const message = afterCompactionMessage(TEMPLATE, {
      session: FINDING,
      count: 2,
      resendState: true,
    });
    const pieces = bitMessagePieces(message);
    expect(pieces).toHaveLength(1);
    const piece = pieces[0];
    if (piece?.kind !== "bit") throw new Error("not a bit message");
    expect(piece.messageKind).toBe("after-compaction");
    expect(isBitOnlyKind(piece.messageKind)).toBe(true);
    expect(piece.framing).toStartWith(
      "bit: your harness compacted this conversation (compaction 2 of this attempt).\n\nYour harness has just compacted this conversation:",
    );
    expect(isAfterCompaction(piece.framing)).toBe(true);
    expect(afterCompactionCountOf(piece.framing)).toBe(2);
    expect(piece.framing).toContain(
      "do not answer this message, and carry on\nfrom where you were.",
    );
    expect(piece.framing).toEndWith(
      sessionStateText(FINDING, "after-compaction"),
    );
    expect(message).not.toContain(HAND_OFF_HEADING);
  });

  test("a target's own file rewords the text and cannot change bit's first line or drop the state", () => {
    const own = briefTemplate(
      "after-compaction",
      "bit: this is the first line now.\n\nShort version:\n\n{{ V.session_state }}",
    );
    const message = afterCompactionMessage(own, {
      session: FINDING,
      count: 1,
      resendState: true,
    });
    const piece = bitMessagePieces(message)[0];
    if (piece?.kind !== "bit") throw new Error("not a bit message");
    // bit's line is first whatever the file says; the file's own "first line" is its text.
    expect(piece.framing).toStartWith(
      `${afterCompactionHeader(1)}\n\nbit: this is the first line now.\n\nShort version:\n\nYOUR INTENT (int-8)`,
    );
    // A file that leaves the state out is not offered: bit's own text is sent.
    expect(
      briefTemplate("after-compaction", "Carry on. Nothing to add."),
    ).toEqual(AFTER_COMPACTION_BRIEF);
    expect(builtInBrief("after-compaction")?.builtIn).toEqual(
      AFTER_COMPACTION_BRIEF,
    );
  });

  test("safe to receive several times: the same state gives the same words, and only the number moves", () => {
    const first = afterCompactionMessage(TEMPLATE, {
      session: FINDING,
      count: 1,
      resendState: true,
    });
    const second = afterCompactionMessage(TEMPLATE, {
      session: FINDING,
      count: 2,
      resendState: true,
    });
    expect(second).toBe(
      first.replace(
        "(compaction 1 of this attempt)",
        "(compaction 2 of this attempt)",
      ),
    );
    // It asks for no answer, starts no task, and says the latest one holds.
    expect(first).toContain("This is not a new task, and nothing has changed");
    expect(first).toContain(
      "You may get it again after a later compaction; the latest one holds.",
    );
  });

  test("nothing to send is no message: re-sending off, or a session nothing is held for", () => {
    expect(
      afterCompactionMessage(TEMPLATE, {
        session: FINDING,
        count: 1,
        resendState: false,
      }),
    ).toBe("");
    expect(
      afterCompactionMessage(TEMPLATE, {
        session: { role: "goal-agent" },
        resendState: true,
      }),
    ).toBe("");
  });

  test("the Nth compaction adds the hand-off request after the state; with re-sending off the request is the whole message", () => {
    const both = afterCompactionMessage(TEMPLATE, {
      session: FINDING,
      count: 5,
      resendState: true,
      handOff: true,
    });
    expect(both).toContain("YOUR INTENT (int-8)");
    expect(both.indexOf(HAND_OFF_HEADING)).toBeGreaterThan(
      both.indexOf("Skills for this intent"),
    );
    const only = afterCompactionMessage(TEMPLATE, {
      session: FINDING,
      count: 5,
      resendState: false,
      handOff: true,
    });
    const piece = bitMessagePieces(only)[0];
    if (piece?.kind !== "bit") throw new Error("not a bit message");
    expect(piece.framing).toBe(
      `${afterCompactionHeader(5)}\n\n${handOffRequest({ count: 5, kind: "finding" })}`,
    );
    expect(only).not.toContain("YOUR INTENT");
    expect(only).not.toContain("Your harness has just compacted");
  });

  test("the hand-off request asks for an inconclusive, out_of_time end in the shape the intent's kind takes, and says what follows", () => {
    const base = handOffRequest({ count: 3 });
    expect(base).toStartWith(
      `${HAND_OFF_HEADING} This was compaction 3 of this attempt, and its goal hands an attempt off after 3:`,
    );
    // Asked again past the number (an earlier request never reached the session — PC fix
    // 1, n1): this compaction's count, and the goal's number as the one it hands off after.
    expect(handOffRequest({ count: 5, handOffAfter: 3 })).toStartWith(
      `${HAND_OFF_HEADING} This was compaction 5 of this attempt, and its goal hands an attempt off after 3:`,
    );
    expect(base).toContain(
      'call end_attempt with verdict "inconclusive", inconclusive_reason "out_of_time", your reason, and a handoff_summary:',
    );
    expect(base).toEndWith(
      "If this attempt is still running at its next compaction, bit winds it down.",
    );
    expect(handOffRequest({ count: 3, kind: "finding" })).toContain(
      'inconclusive_reason "out_of_time", finding_result "inconclusive" and marker_results for what you did check, your reason',
    );
    expect(handOffRequest({ count: 3, kind: "fact_check" })).toContain(
      'inconclusive_reason "out_of_time" and fact_check_result "not_confirmed", your reason',
    );
    expect(handOffRequest({ count: 3, kind: "verification" })).toContain(
      'inconclusive_reason "out_of_time" and verification_result "inconclusive", your reason',
    );
  });

  test("the first line is recognised with or without a number, and nothing else is", () => {
    expect(afterCompactionHeader()).toBe(
      "bit: your harness compacted this conversation.",
    );
    expect(isAfterCompaction(afterCompactionHeader())).toBe(true);
    expect(afterCompactionCountOf(afterCompactionHeader())).toBeUndefined();
    expect(
      afterCompactionCountOf(`\n${afterCompactionHeader(12)}\n\nrest`),
    ).toBe(12);
    expect(isAfterCompaction("bit: you now work as attempt att-2")).toBe(false);
    expect(isAfterCompaction("Your harness compacted this conversation.")).toBe(
      false,
    );
  });
});
