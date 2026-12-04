/** The planner channels' words and the note an Edit first takes (goal-loop slice 4b). */
import { describe, expect, test } from "bun:test";

import type {
  PendingQuestion,
  PlanRoundView,
  PlannerNoteView,
} from "@bit/contracts";

import {
  agoText,
  carriedLine,
  noteState,
  noteNumberOf,
  noteToEdit,
  notesCarried,
} from "../src/lib/plannerChannels";
import { dayText } from "../src/lib/dates";

const asked = (question: string, header: string | null = null) =>
  ({
    questionId: "q",
    harnessSessionId: "s",
    fields: [
      {
        key: "k",
        header,
        question,
        kind: "one",
        options: [],
        custom: true,
        required: false,
      },
    ],
    askedAt: null,
    answerability: "live",
    attemptId: null,
    roundId: null,
    goalId: "g",
    importId: null,
  }) satisfies PendingQuestion;

describe("Edit first", () => {
  test("takes the note quoted in curly or straight quotes", () => {
    expect(
      noteToEdit(asked("Send this note to the planner? “Try X.”"), {
        k: ["Edit first"],
      }),
    ).toBe("Try X.");
    expect(
      noteToEdit(asked('Send this note to the planner? "Try Y."'), {
        k: [" edit first "],
      }),
    ).toBe("Try Y.");
  });

  test("takes nothing for another answer, another question or no quote", () => {
    const question = asked("Send this note to the planner? “Try X.”");
    expect(noteToEdit(question, { k: ["Send note"] })).toBeUndefined();
    expect(
      noteToEdit(asked("Record this answer? “A.”"), { k: ["Edit first"] }),
    ).toBeUndefined();
    expect(
      noteToEdit(asked("Send this note to the planner?"), {
        k: ["Edit first"],
      }),
    ).toBeUndefined();
  });
});

describe("a round's notes", () => {
  const notes = [
    { noteId: "a", number: 2, state: "adopted" as const, resolvedHere: true },
    { noteId: "b", number: 3, state: "waiting" as const, resolvedHere: false },
    { noteId: "c", number: 4, state: "declined" as const, resolvedHere: false },
  ];

  test("only a settled round carries the notes it did not resolve", () => {
    expect(notesCarried(notes, false)).toEqual([]);
    expect(notesCarried(notes, true).map((note) => note.number)).toEqual([
      3, 4,
    ]);
  });

  test("a note the goal's end closed did not go on to a next round: the line says the goal ended (ST3c, item 16)", () => {
    const closed = {
      noteId: "d",
      number: 5,
      state: "goal_ended" as const,
      resolvedHere: false,
    };
    expect(carriedLine([closed])).toBe(
      "Note #5 was not resolved in this round; the goal ended before it was acted on.",
    );
    expect(carriedLine([closed])).not.toContain("next round");
    expect(carriedLine([notes[2]!, closed])).toBe(
      "Note #4 was not resolved in this round and went on to the next round. Note #5 was not resolved in this round; the goal ended before it was acted on.",
    );
  });

  test("its line counts and says where a waiting note is", () => {
    expect(carriedLine([notes[1]!])).toBe(
      "Note #3 was not resolved in this round and went on to the next round, where it waits to be resolved.",
    );
    expect(carriedLine([notes[1]!, notes[2]!])).toBe(
      "Notes #3, #4 were not resolved in this round and went on to the next round.",
    );
  });

  test("a card's number is read off its headline", () => {
    expect(noteNumberOf("Note #12 · waiting for the next round")).toBe(12);
    expect(noteNumberOf("Steer queued")).toBeUndefined();
  });
});

describe("a note's state in words (fix 1, M1)", () => {
  const note = (over: Partial<PlannerNoteView> = {}): PlannerNoteView => ({
    noteId: "pn_1",
    goalId: "g",
    number: 1,
    text: "t",
    intentIds: [],
    harnessSessionId: null,
    chatTitle: null,
    sentAt: 0,
    state: "waiting",
    resolution: null,
    rounds: [],
    ...over,
  });

  test("waiting promises Plan next only on a running goal", () => {
    expect(noteState(note(), "running", []).detail).toBe(
      "Start one with Plan next.",
    );
    expect(noteState(note(), "paused", []).detail).not.toContain("Plan next");
    expect(noteState(note(), undefined, []).detail).toBe("");
  });

  test("a waiting note on a goal that never ran says start, not resume (bug-forge A fix 1, L1)", () => {
    expect(noteState(note(), "paused", [], true).detail).toBe(
      "The goal has not started, so no round starts until you start it.",
    );
    expect(noteState(note(), "paused", [], false).detail).toBe(
      "The goal is paused, so no round starts until it is resumed.",
    );
  });

  test("an ended goal's waiting note was never acted on, and a note its end closed says so whatever the goal reads (ST3c, item 16)", () => {
    for (const status of [
      "ended",
      "completed_met",
      "completed_not_met",
    ] as const)
      expect(noteState(note(), status, []).pill).toBe("Never acted on");
    const closed = noteState(note({ state: "goal_ended" }), undefined, []);
    expect(closed.pill).toBe("Never acted on");
    expect(closed.detail).toBe("The goal ended before it was acted on.");
  });

  test("a note the butler carried out reads done, with its intents, not the main agent's adoption (ST3c, item 17)", () => {
    const resolution = {
      reason: "Steered the worker on int-3.",
      intentIds: ["int-3"],
      roundId: "r",
      roundNumber: 2,
      resolvedAt: 1,
    };
    const done = noteState(
      note({ state: "done", resolution: { ...resolution, outcome: "done" } }),
      "running",
      [],
    );
    expect(done.pill).toBe("Done");
    expect(done.tone).toBe("adopted");
    expect(
      noteState(
        note({
          state: "adopted",
          resolution: { ...resolution, outcome: "adopted" },
        }),
        "running",
        [],
      ).pill,
    ).toBe("Adopted");
  });

  test("a running round that took it is resolving it; a settled one is not", () => {
    const taken = note({ rounds: [{ roundId: "r", roundNumber: 4 }] });
    const round = (status: "running" | "settled") =>
      ({ roundId: "r", number: 4, status }) as PlanRoundView;
    expect(noteState(taken, "running", [round("running")]).pill).toBe(
      "Being resolved in round 4",
    );
    expect(noteState(taken, "running", [round("settled")]).pill).toBe(
      "Waiting for the next round",
    );
  });

  test("a note sent while a round runs waits for the round after it, not for Plan next (4b L2)", () => {
    const running = {
      roundId: "r5",
      number: 5,
      status: "running",
    } as PlanRoundView;
    const state = noteState(note(), "running", [running]);
    expect(state.pill).toBe("Waiting for the next round");
    expect(state.detail).toBe(
      "Round 5 is running and did not take it; it waits for the round after round 5.",
    );
    expect(state.detail).not.toContain("Plan next");
  });

  test("relative times, and the app's one date form past a day (fix 2, L3)", () => {
    const now = new Date(2026, 10, 29, 12, 0).getTime();
    expect(agoText(now - 30_000, now)).toBe("just now");
    expect(agoText(now - 6 * 60_000, now)).toBe("6 min ago");
    expect(agoText(now - 2 * 3_600_000, now)).toBe("2 h ago");
    const yesterday = new Date(2026, 10, 28, 9, 24).getTime();
    expect(agoText(yesterday, now)).toMatch(/^yesterday 09:24$/u);
    expect(agoText(yesterday, now)).toBe(dayText(yesterday, now));
    // Ahead of this tab's clock (the server's a little ahead): just now, never an age.
    expect(agoText(now + 90_000, now)).toBe("just now");
  });
});
