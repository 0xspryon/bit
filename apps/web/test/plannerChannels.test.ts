/** The planner channels' words and the note an Edit first takes (goal-loop slice 4b). */
import { describe, expect, test } from "bun:test";

import type { PendingQuestion } from "@bit/contracts";

import {
  carriedLine,
  noteNumberOf,
  noteToEdit,
  notesCarried,
} from "../src/lib/plannerChannels";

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
