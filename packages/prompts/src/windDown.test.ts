/** The wind-down briefs (slice 6d, bug-forge B): the request, and the resumed attempt's brief. */
import { describe, expect, test } from "bun:test";

import {
  BIT_MESSAGE_KINDS,
  builtInBrief,
  isBitOnlyKind,
  resumeAfterPauseBriefText,
  splitBitMessage,
  windDownRequestMessage,
} from "./index";

const request = builtInBrief("pause-wind-down-request");
const resume = builtInBrief("resume-after-pause");

describe("the Pause wind-down request", () => {
  test("is a built-in brief in the same catalogue as the handoff briefs, sent in its own bit-only tag", () => {
    expect(request?.name).toBe("Pause wind-down request");
    expect(request?.kind).toBe("wind-down-request");
    expect(BIT_MESSAGE_KINDS).toContain("wind-down-request");
    expect(isBitOnlyKind("wind-down-request")).toBe(true);
  });

  test("asks a worker to record what it has not and to answer with a handoff summary, within the minutes it has", () => {
    if (request === undefined) throw new Error("no brief");
    const message = windDownRequestMessage(request.builtIn, {
      why: "paused",
      minutes: 5,
      role: "worker",
    });
    const split = splitBitMessage(message);
    expect(split?.kind).toBe("wind-down-request");
    expect(split?.operatorText).toBeUndefined();
    expect(message).toContain("The operator paused this goal");
    expect(message).toContain("at\nmost 5 minutes;");
    expect(message).toContain("record_observation");
    expect(message).toContain("handoff summary");
    expect(message).not.toContain("Draft nothing new");
  });

  test("asks a planner stage to keep what it worked out and draft nothing new", () => {
    if (request === undefined) throw new Error("no brief");
    const message = windDownRequestMessage(request.builtIn, {
      why: "ended",
      minutes: 0.4,
      role: "planner",
    });
    expect(message).toContain("The operator ended this goal");
    // Never "0 minutes": a shortened window still says one, in the singular.
    expect(message).toContain("at\nmost 1 minute;");
    expect(message).toContain("Draft nothing new");
    expect(message).not.toContain("record_observation");
  });

  test("says a completed goal as completed", () => {
    if (request === undefined) throw new Error("no brief");
    expect(
      windDownRequestMessage(request.builtIn, {
        why: "completed",
        minutes: 5,
        role: "worker",
      }),
    ).toContain("This goal was completed");
  });
});

describe("the Resume after pause brief", () => {
  const base = {
    thesis: "Can SAVE10 be redeemed twice?",
    conditions: "",
    attemptNumber: 2,
    attemptId: "att-9",
    outcome: "with its outcome uncertain" as const,
    lastRequests: "",
  };

  test("is a worker brief of its own kind", () => {
    expect(resume?.name).toBe("Resume after pause");
    expect(resume?.to).toBe("worker");
    expect(isBitOnlyKind("worker-resume")).toBe(true);
  });

  test("gives the wound-down attempt's summary and the way to read every earlier attempt", () => {
    if (resume === undefined) throw new Error("no brief");
    const text = resumeAfterPauseBriefText(resume.builtIn, {
      ...base,
      woundDown: true,
      summary: "Tried POST /redeem twice; obs-3.",
    });
    expect(text).toContain(
      "Attempt 2 (att-9) on this\nintent was asked to wind down when the operator paused this goal, and stopped.",
    );
    expect(text).toContain("Tried POST /redeem twice; obs-3.");
    expect(text).toContain("list_attempts");
    expect(text).toContain("read_attempt(attempt_id)");
    expect(text).toContain("When an attempt's transcript is gone");
    expect(text).toContain("none stated");
  });

  test("with no summary, points the new attempt at read_attempt", () => {
    if (resume === undefined) throw new Error("no brief");
    const text = resumeAfterPauseBriefText(resume.builtIn, {
      ...base,
      woundDown: false,
      outcome: "negative",
      summaryMissing: "the worker did not write it in time",
    });
    expect(text).toContain("ended negative before the pause");
    expect(text).toContain(
      'No summary: the worker did not write it in time. Read the attempt itself with read_attempt("att-9").',
    );
  });

  test("an attempt the server's stop cut off is said to be, never to have stopped in time (bug-forge B fix 1, M1)", () => {
    if (resume === undefined) throw new Error("no brief");
    const text = resumeAfterPauseBriefText(resume.builtIn, {
      ...base,
      woundDown: true,
      cutOff: true,
      summaryMissing:
        "the server stopped while it wound down, before it answered the wind-down request; whether its last tool calls took effect is unknown",
    });
    expect(text).toContain(
      "was cut off before it answered — the server stopped, or its session ended, while it wound down — so whether its last tool calls took effect is unknown.",
    );
    expect(text).not.toContain("and stopped.");
    expect(text).toContain('read_attempt("att-9")');
  });
});
