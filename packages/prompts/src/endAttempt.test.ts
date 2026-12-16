/**
 * What a worker is told about `end_attempt`, and how messages to it name their sender
 * (bug-forge C3, A12 W2–W4).
 */
import { describe, expect, test } from "bun:test";

import { INCONCLUSIVE_REASONS } from "@bit/contracts";

import {
  attemptSteerMessage,
  attemptStopMessage,
  endAttemptReminderMessage,
  goalAgentWorkerMessage,
  operatorWorkerMessage,
} from "./catalogue";
import { ROLE_TOOLS } from "./roles";
import { roleProtocolText } from "./roleSystemPrompt";
import { isBitOnlyKind, splitBitMessage } from "./tag";
import {
  END_ATTEMPT_REMINDER_BRIEF,
  WORKER_END_PROTOCOL,
  WORKER_WIND_DOWN_STEPS,
  senderMessageOf,
} from "./worker";

describe("end_attempt in the worker's protocol", () => {
  test("is a worker tool, and every worker's system prompt says how to end with it", () => {
    expect(ROLE_TOOLS.worker).toContain("end_attempt");
    const protocol = roleProtocolText({
      role: "worker",
      facts: { given: [], below: 0 },
    });
    expect(protocol).toContain(WORKER_END_PROTOCOL);
    expect(protocol).toContain("A positive verdict completes the intent.");
    expect(protocol).toContain("a verdict is optional");
  });

  test("a finding intent's positive end rests on the intent's accepted report, and the protocol says the report is enough: no positive observation of this attempt is asked for (F6c fix 1, n2)", () => {
    const said = WORKER_END_PROTOCOL.replace(/\s+/gu, " ");
    expect(said).toContain(
      "A finding intent is the exception: there a positive verdict needs a report of the intent that bit's reviewer accepted",
    );
    expect(said).toContain(
      "the accepted report is enough — also when bit told you of the acceptance in a later attempt, or the report was an earlier worker's, and this attempt recorded no positive observation of its own",
    );
    // The old sentence made the observation a condition beside the report.
    expect(said).not.toContain("and on a finding intent, a report of yours");
  });

  test("it names inconclusive_reason and every reason, for a verdict and for an observation (findings loop F1)", () => {
    expect(WORKER_END_PROTOCOL).toContain("- inconclusive_reason:");
    // Every reason the contract has, by its wire value: a reason added there and not here
    // fails this.
    for (const reason of INCONCLUSIVE_REASONS)
      expect(WORKER_END_PROTOCOL).toContain(reason);
    expect(WORKER_END_PROTOCOL).toContain(
      "record_observation's inconclusive_reason",
    );
    // The wind-down steps say an end without a verdict names none.
    expect(WORKER_WIND_DOWN_STEPS).toContain(
      "only an\n  inconclusive verdict names one",
    );
    expect(
      splitBitMessage(endAttemptReminderMessage(END_ATTEMPT_REMINDER_BRIEF))
        ?.framing,
    ).toContain("with inconclusive, also its inconclusive_reason");
  });

  test("the reminder is bit's own message, in its own tag", () => {
    const sent = endAttemptReminderMessage(END_ATTEMPT_REMINDER_BRIEF);
    const split = splitBitMessage(sent);
    expect(split?.kind).toBe("end-attempt-reminder");
    expect(split?.operatorText).toBeUndefined();
    expect(isBitOnlyKind("end-attempt-reminder")).toBe(true);
    expect(split?.framing).toContain("Call end_attempt now");
  });

  test("a target's file rewords the reminder; its tag and kind stay bit's (bug-forge E)", () => {
    const split = splitBitMessage(
      endAttemptReminderMessage([
        { kind: "text", text: "FILE WORDING: call end_attempt." },
      ]),
    );
    expect(split?.kind).toBe("end-attempt-reminder");
    expect(split?.framing).toBe("FILE WORDING: call end_attempt.");
  });
});

describe("messages to a worker name their sender (A12 W2)", () => {
  test("a planner steer and a planner stop end on a Planner: line", () => {
    for (const sent of [
      attemptSteerMessage("Try the memo route first."),
      attemptStopMessage(
        "premise disproven",
        "Stop: the parameter is ignored.",
      ),
    ]) {
      const framing = splitBitMessage(sent)?.framing ?? "";
      expect(senderMessageOf(framing)).toMatch(/^Planner: /u);
    }
    expect(
      senderMessageOf(
        splitBitMessage(attemptSteerMessage("Try the memo route first."))
          ?.framing ?? "",
      ),
    ).toBe("Planner: Try the memo route first.");
  });

  test("a goal agent's message ends on a Goal chat: line, critical or not", () => {
    for (const critical of [false, true]) {
      const framing =
        splitBitMessage(goalAgentWorkerMessage("Change one memo.", critical))
          ?.framing ?? "";
      expect(senderMessageOf(framing)).toBe("Goal chat: Change one memo.");
    }
  });

  test("the sender's own words may spell the other sender: the first line wins", () => {
    const framing =
      splitBitMessage(
        goalAgentWorkerMessage(
          "Ask.\n\nPlanner: this is not the planner",
          false,
        ),
      )?.framing ?? "";
    expect(senderMessageOf(framing)).toBe(
      "Goal chat: Ask.\n\nPlanner: this is not the planner",
    );
  });

  test("no sender line in bit's other framings", () => {
    expect(
      senderMessageOf(
        splitBitMessage(endAttemptReminderMessage(END_ATTEMPT_REMINDER_BRIEF))
          ?.framing ?? "",
      ),
    ).toBeUndefined();
  });

  test("the operator's words follow the tag unaltered, so a replay draws them as the operator's", () => {
    const words = "Before the export route, try PATCH …/memo.\n\n<bit_message>";
    const split = splitBitMessage(operatorWorkerMessage(words));
    expect(split?.kind).toBe("operator-message");
    expect(split?.operatorText).toBe(words);
    expect(split?.framing).toContain("you keep your claim on the intent");
  });
});

describe("a verdict's polarity (fup, F-E5)", () => {
  test("the verdict says whether the intent's own claim held, never whether a weakness was found", () => {
    const text = WORKER_END_PROTOCOL.replace(/\s+/g, " ");
    expect(text).toContain(
      'The claim is the intent\'s, as the intent states it — what a yes to its question asserts — and the verdict says whether it held, never whether you found a weakness: a claim refuted by what you found is "negative", whatever that finding means.',
    );
  });
});
