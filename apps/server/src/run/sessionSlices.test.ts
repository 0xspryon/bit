/** Each attempt's own part of a reopened session (bug-forge C4). */
import { describe, expect, test } from "bun:test";

import {
  RESUMED_SESSION_BRIEF,
  resumedSessionMessage,
  taskReadyMessage,
  wrapBitMessage,
} from "@bit/prompts";

import type { MessageEntry } from "../harness/agentHarness";

import { attemptPart, attemptSlice, sessionMarks } from "./sessionSlices";

const said = (type: string, text: string): MessageEntry => ({
  type,
  text,
  error: undefined,
  parts: [],
  model: undefined,
  at: undefined,
});

const reopened = (attemptId: string, previous: string) =>
  said(
    "user",
    resumedSessionMessage(RESUMED_SESSION_BRIEF, {
      attemptId,
      previousAttemptId: previous,
      previousNumber: 1,
      story: "paused",
      uncertainCalls: [],
    }),
  );

/** A session attempt A opened, B reopened, then C reopened. */
const session = (): readonly MessageEntry[] => [
  said("user", taskReadyMessage("worker-attempt")),
  said("assistant", "A: tried GET /a."),
  said(
    "user",
    wrapBitMessage({ kind: "wind-down-request", framing: "Wrap up." }),
  ),
  said("assistant", "A: wound down."),
  reopened("att_B", "att_A"),
  said("assistant", "B: I remember GET /a."),
  reopened("att_C", "att_B"),
  said("assistant", "C: carrying on."),
];

const texts = (entries: readonly MessageEntry[]) =>
  entries.map((entry) => entry.text.split("\n")[0] ?? "");

describe("one session, several attempts", () => {
  test("the marks name the attempts that reopened it, where they began", () => {
    expect(sessionMarks(session())).toEqual([
      { index: 4, attemptId: "att_B", previousAttemptId: "att_A" },
      { index: 6, attemptId: "att_C", previousAttemptId: "att_B" },
    ]);
  });

  test("the attempt that opened it owns everything before the first reopen; each reopen owns its part", () => {
    const entries = session();
    expect(texts(attemptSlice(entries, "att_A", false))).toEqual([
      '<bit_message kind="worker-attempt">',
      "A: tried GET /a.",
      '<bit_message kind="wind-down-request">',
      "A: wound down.",
    ]);
    expect(texts(attemptSlice(entries, "att_B", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "B: I remember GET /a.",
    ]);
    expect(texts(attemptSlice(entries, "att_C", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "C: carrying on.",
    ]);
  });

  test("a session nobody reopened is the opener's whole", () => {
    const entries = session().slice(0, 4);
    expect(attemptSlice(entries, "att_A", false)).toHaveLength(4);
  });

  test("a reopened attempt whose first message never reached the harness has no part — never the earlier attempt's", () => {
    const entries = session().slice(0, 4);
    expect(attemptSlice(entries, "att_B", true)).toEqual([]);
  });

  test("an agent quoting the resume message is not a mark: only bit's user entries are", () => {
    const quoted = said(
      "assistant",
      resumedSessionMessage(RESUMED_SESSION_BRIEF, {
        attemptId: "att_X",
        previousAttemptId: "att_A",
        previousNumber: 1,
        story: "paused",
        uncertainCalls: [],
      }),
    );
    expect(sessionMarks([...session().slice(0, 2), quoted])).toEqual([]);
  });

  test("a user entry that only quotes a resume message after other words is not a mark", () => {
    const quoted = said(
      "user",
      `Earlier transcript:\n${reopened("att_X", "att_A").text}`,
    );
    expect(sessionMarks([...session().slice(0, 2), quoted])).toEqual([]);
  });

  test("Claude Code's own reply written on resume — model <synthetic>, just before the mark — is in no attempt's part", () => {
    const synthetic: MessageEntry = {
      ...said("assistant", "No response requested."),
      model: "<synthetic>",
    };
    const entries = [
      ...session().slice(0, 4),
      synthetic,
      ...session().slice(4, 6),
      { ...synthetic },
      ...session().slice(6),
    ];
    expect(texts(attemptSlice(entries, "att_A", false))).not.toContain(
      "No response requested.",
    );
    expect(attemptSlice(entries, "att_A", false)).toHaveLength(4);
    expect(texts(attemptSlice(entries, "att_B", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "B: I remember GET /a.",
    ]);
    // A reply of the worker's own just before a mark stays its own.
    const own = [...session().slice(0, 4), ...session().slice(4)];
    expect(attemptSlice(own, "att_A", false)).toHaveLength(4);
  });

  test("a reopened attempt without its mark in a whole read never reached it; in a cut read, it was compacted away", () => {
    const entries = session().slice(0, 4);
    expect(attemptPart(entries, { id: "att_B", continues: true })).toEqual({
      entries: [],
      missing: "never_reached",
    });
    const cut = [summary(5_000), said("assistant", "B: after it.")];
    expect(
      attemptPart(cut, {
        id: "att_A",
        continues: false,
        startedAt: 0,
        endedAt: 1_000,
      }),
    ).toEqual({ entries: [], missing: "compacted" });
  });
});

const summary = (at: number): MessageEntry => ({
  ...said(
    "user",
    "This session is being continued from a previous conversation.",
  ),
  marker: "compacted",
  at,
});

describe("a compaction (bug-forge C4 fix 1, M1)", () => {
  test("in a whole read — Pi's branch, or Claude Code's every segment — the summary is part of the attempt it falls in, and every mark still splits", () => {
    const entries = [
      ...session().slice(0, 5),
      summary(5_000),
      said("assistant", "B: after the compaction."),
      ...session().slice(6),
    ];
    expect(texts(attemptSlice(entries, "att_A", false))).toHaveLength(4);
    expect(texts(attemptSlice(entries, "att_B", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "This session is being continued from a previous conversation.",
      "B: after the compaction.",
    ]);
    expect(texts(attemptSlice(entries, "att_C", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "C: carrying on.",
    ]);
  });

  test("a read that opens at the summary gives what precedes its first mark to the attempt that ran when it was compacted, by time", () => {
    const cut = [
      summary(5_000),
      said("assistant", "B: after the compaction."),
      ...session().slice(6),
    ];
    const B = {
      id: "att_B",
      continues: true,
      startedAt: 4_000,
      endedAt: 6_000,
    };
    expect(texts(attemptPart(cut, B).entries)).toEqual([
      "This session is being continued from a previous conversation.",
      "B: after the compaction.",
    ]);
    // Its part may be only its end: the read is cut (bug-forge E, L1).
    expect(attemptPart(cut, B).partial).toBe(true);
    // Still running (no end yet) is inside its run too.
    expect(attemptPart(cut, { ...B, endedAt: null }).entries).toHaveLength(2);
    // Ended before the compaction, or started after it: not its part.
    expect(attemptPart(cut, { ...B, endedAt: 4_999 }).missing).toBe(
      "compacted",
    );
    expect(attemptPart(cut, { ...B, startedAt: 5_001 }).missing).toBe(
      "compacted",
    );
    // An opener that ran then gets it too; one with no times cannot be placed.
    expect(
      attemptPart(cut, { ...B, id: "att_A", continues: false }).entries,
    ).toHaveLength(2);
    expect(attemptPart(cut, { id: "att_A", continues: false }).missing).toBe(
      "compacted",
    );
    // An attempt whose mark survived keeps its own part, whatever the times.
    expect(
      texts(
        attemptPart(cut, {
          id: "att_C",
          continues: true,
          startedAt: 0,
          endedAt: 1,
        }).entries,
      ),
    ).toEqual([
      '<bit_message kind="worker-session-resume">',
      "C: carrying on.",
    ]);
  });

  test("a worker quoting the resume text after a compaction places no mark", () => {
    const quoted = said("user", `Earlier:\n${reopened("att_X", "att_B").text}`);
    const cut = [summary(5_000), quoted, said("assistant", "B: fine.")];
    expect(sessionMarks(cut)).toEqual([]);
    expect(
      attemptPart(cut, {
        id: "att_B",
        continues: true,
        startedAt: 4_000,
        endedAt: null,
      }).entries,
    ).toHaveLength(3);
  });
});

describe("a compaction made inside the prompt that reopens the session (PC fix 1, PC-1)", () => {
  const at = (entry: MessageEntry, time: number): MessageEntry => ({
    ...entry,
    at: time,
  });
  const compacted = (time: number): MessageEntry => ({
    ...said("user", "Summary so far."),
    at: time,
    marker: "compacted",
  });
  // Pi's order (measured): the compaction entry, then the resume message.
  const entries = (compactedAt: number): readonly MessageEntry[] => [
    at(said("user", taskReadyMessage("worker-attempt")), 1_000),
    at(said("assistant", "A: cut here."), 2_000),
    compacted(compactedAt),
    at(reopened("att_B", "att_A"), 5_010),
    at(said("assistant", "B: carrying on."), 6_000),
  ];
  const a = { id: "att_A", continues: false, startedAt: 900, endedAt: 2_500 };
  const b = { id: "att_B", continues: true, startedAt: 4_000, endedAt: null };

  test("it is the reopened attempt's — the one whose run and count it is in — and no longer the earlier attempt's", () => {
    // Made at 5 000, after B started at 4 000: inside B's prompt.
    const read = entries(5_000);
    expect(texts(attemptPart(read, b, [a, b]).entries)).toEqual([
      "Summary so far.",
      '<bit_message kind="worker-session-resume">',
      "B: carrying on.",
    ]);
    expect(texts(attemptPart(read, a, [a, b]).entries)).toEqual([
      '<bit_message kind="worker-attempt">',
      "A: cut here.",
    ]);
  });

  test("one made while no attempt ran — before the reopened attempt started — stays the earlier attempt's", () => {
    const read = entries(3_000);
    expect(texts(attemptPart(read, b, [a, b]).entries)).toEqual([
      '<bit_message kind="worker-session-resume">',
      "B: carrying on.",
    ]);
    expect(texts(attemptPart(read, a, [a, b]).entries)).toEqual([
      '<bit_message kind="worker-attempt">',
      "A: cut here.",
      "Summary so far.",
    ]);
  });

  test("a read told nothing of the reopened attempt's start keeps the mark as where its part begins", () => {
    const read = entries(5_000);
    expect(texts(attemptSlice(read, "att_B", true))).toEqual([
      '<bit_message kind="worker-session-resume">',
      "B: carrying on.",
    ]);
    // The earlier attempt, read without its siblings, keeps the compaction as before.
    expect(texts(attemptPart(read, a).entries)).toEqual([
      '<bit_message kind="worker-attempt">',
      "A: cut here.",
      "Summary so far.",
    ]);
  });
});

describe("a cut read, with the session's other attempts (bug-forge E, C4 review 2 N4)", () => {
  const cut = [
    summary(5_000),
    said("assistant", "after a compaction made while paused"),
    reopened("att_D", "att_B"),
    said("assistant", "D: carrying on."),
  ];
  const A = { id: "att_A", continues: false, startedAt: 0, endedAt: 1_000 };
  const B = { id: "att_B", continues: true, startedAt: 2_000, endedAt: 3_000 };
  // Killed mid-resume: its row is there, its message never reached the session.
  const C = { id: "att_C", continues: true, startedAt: 3_500, endedAt: 4_000 };
  const D = { id: "att_D", continues: true, startedAt: 6_000, endedAt: null };
  const siblings = [A, B, C, D];

  test("a compaction made while no attempt ran goes to the last one before it that reached the session", () => {
    // C ended last before it, but D's mark says the session last worked as B: C's message
    // never reached it, so B — whose part the whole read would end at D's mark — gets it.
    expect(texts(attemptPart(cut, B, siblings).entries)).toEqual([
      "This session is being continued from a previous conversation.",
      "after a compaction made while paused",
    ]);
    expect(attemptPart(cut, B, siblings).partial).toBe(true);
    expect(attemptPart(cut, A, siblings).missing).toBe("compacted");
    // Without the siblings, nobody can be told: the head is nobody's.
    expect(attemptPart(cut, B).missing).toBe("compacted");
  });

  test("an attempt a later mark skipped never reached the session; one it names was compacted away", () => {
    expect(attemptPart(cut, C, siblings).missing).toBe("never_reached");
    expect(attemptPart(cut, C).missing).toBe("compacted");
    // With C named by D's mark instead, C was compacted away — and holds the head.
    const named = [
      summary(5_000),
      said("assistant", "after it"),
      reopened("att_D", "att_C"),
    ];
    expect(attemptPart(named, C, siblings).partial).toBe(true);
    expect(attemptPart(named, B, siblings).missing).toBe("compacted");
  });
});

describe("Claude Code's own replies (bug-forge E, C4 review 2 N1)", () => {
  const synthetic = (text: string): MessageEntry => ({
    ...said("assistant", text),
    model: "<synthetic>",
  });

  test("a <synthetic> reply just before a compaction is left out of the part; elsewhere it stays", () => {
    const entries = [
      said("user", taskReadyMessage("worker-attempt")),
      said("assistant", "A: work."),
      synthetic("No response requested."),
      summary(5_000),
      said("assistant", "A: after it."),
      synthetic("API Error: overloaded"),
    ];
    expect(texts(attemptSlice(entries, "att_A", false))).toEqual([
      '<bit_message kind="worker-attempt">',
      "A: work.",
      "This session is being continued from a previous conversation.",
      "A: after it.",
      "API Error: overloaded",
    ]);
  });
});
