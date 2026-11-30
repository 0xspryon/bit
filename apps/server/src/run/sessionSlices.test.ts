/** Each attempt's own part of a reopened session (bug-forge C4). */
import { describe, expect, test } from "bun:test";

import {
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
    resumedSessionMessage({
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
      { index: 4, attemptId: "att_B" },
      { index: 6, attemptId: "att_C" },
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
      resumedSessionMessage({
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
