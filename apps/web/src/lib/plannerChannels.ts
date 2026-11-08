/**
 * The planner channels in the browser (goal-loop slice 4b): planner questions on Overview,
 * notes to the planner, and the goal chat's "Send this note to the planner?" dock.
 *
 * Pure, so the DOM suite and the logic tests read the same words the components show.
 */
import { getContext, setContext } from "svelte";

import type {
  PendingQuestion,
  PlannerNoteView,
  PlannerQuestionView,
  QuestionAnswers,
  RoundNoteView,
} from "@bit/contracts";

/**
 * The note the goal agent's "Send this note to the planner?" question quotes, when the
 * operator chose **Edit first** in it (A9 H2e): the composer is given the note to reword.
 *
 * Read off the agent's own question, because the dock is the harness's question tool and
 * carries no note of its own: the goal agent's definition tells it to quote the note in
 * “curly quotes” in the question. `undefined` when no field asks to send a note, the
 * operator did not choose Edit first, or nothing is quoted.
 */
export const noteToEdit = (
  pending: PendingQuestion,
  answers: QuestionAnswers,
): string | undefined => {
  for (const field of pending.fields) {
    if (!/note to the planner/i.test(`${field.header ?? ""} ${field.question}`))
      continue;
    const chosen = answers[field.key] ?? [];
    if (!chosen.some((answer) => /^edit first$/i.test(answer.trim()))) continue;
    const quoted =
      /“([^”]+)”/u.exec(field.question) ?? /"([^"]+)"/u.exec(field.question);
    const note = quoted?.[1]?.trim();
    if (note !== undefined && note !== "") return note;
  }
  return undefined;
};

/** The open questions, newest first, and the answered ones. */
export const questionGroups = (
  questions: readonly PlannerQuestionView[],
): {
  readonly open: readonly PlannerQuestionView[];
  readonly answered: readonly PlannerQuestionView[];
} => ({
  open: questions.filter((question) => question.state === "open"),
  answered: questions.filter((question) => question.state === "answered"),
});

/** Waiting notes, then resolved ones, each newest first. */
export const noteGroups = (
  notes: readonly PlannerNoteView[],
): {
  readonly waiting: readonly PlannerNoteView[];
  readonly resolved: readonly PlannerNoteView[];
} => ({
  waiting: notes.filter((note) => note.state === "waiting"),
  resolved: notes.filter((note) => note.state !== "waiting"),
});

/**
 * A waiting note's state in words. Nothing starts a round by itself yet ("Plan
 * automatically" is held), so it never promises one.
 */
export const WAITING_WORDS =
  "Waiting for the next round — start one with Plan next";

/** The DOM id a note's entry on Overview carries, which "notes: #3" links to. */
export const noteAnchor = (number: number): string =>
  `planner-note-${String(number)}`;

/**
 * A settled round's notes it left unresolved (H3): they went on to the next round, and the
 * round's entry says so. Empty while the round runs.
 */
export const notesCarried = (
  notes: readonly RoundNoteView[],
  settled: boolean,
): readonly RoundNoteView[] =>
  settled ? notes.filter((note) => !note.resolvedHere) : [];

/**
 * What a round's entry says about the notes it took and did not resolve: never lost, they
 * went on to the next round.
 */
export const carriedLine = (carried: readonly RoundNoteView[]): string => {
  const names = carried.map((note) => `#${String(note.number)}`).join(", ");
  const one = carried.length === 1;
  const waiting = carried.every((note) => note.state === "waiting");
  return `${one ? "Note" : "Notes"} ${names} ${one ? "was" : "were"} not resolved in this round and went on to the next round${
    waiting ? `, where ${one ? "it waits" : "they wait"} to be resolved` : ""
  }.`;
};

/** The live kind of a note sent from the goal chat: its card (A9 H2e). */
export const NOTE_SENT_KIND = "plan.note.sent";

/** A note card's number, from its headline ("Note #3 · waiting for the next round"). */
export const noteNumberOf = (headline: string): number | undefined => {
  const found = /^Note #(\d+)/u.exec(headline);
  return found === null ? undefined : Number(found[1]);
};

const NOTE_OPENER = Symbol("planner-note-opener");

/** Gives the chat's note cards a way to show a note on Overview. Call during init. */
export const setNoteOpener = (open: (number: number) => void): void => {
  setContext(NOTE_OPENER, open);
};

/** The note opener a chat above set, or `undefined` (a chat with no Overview to link to). */
export const noteOpener = (): ((number: number) => void) | undefined =>
  getContext<((number: number) => void) | undefined>(NOTE_OPENER);
