/**
 * The planner channels in the browser (goal-loop slice 4b): planner questions on Overview,
 * notes to the planner, and the goal chat's "Send this note to the planner?" dock.
 *
 * Pure, so the DOM suite and the logic tests read the same words the components show.
 */
import { getContext, setContext } from "svelte";

import type {
  GoalStatus,
  PendingQuestion,
  PlanRoundView,
  PlannerNoteView,
  PlannerQuestionView,
  QuestionAnswers,
  RoundNoteView,
} from "@bit/contracts";

import { dayText } from "./dates";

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

/**
 * The open questions, newest first, the answered ones, and the ones the operator dismissed
 * (`withdrawn`, round uata): no longer asked, kept in the fold so a dismissal can be read.
 */
export const questionGroups = (
  questions: readonly PlannerQuestionView[],
): {
  readonly open: readonly PlannerQuestionView[];
  readonly answered: readonly PlannerQuestionView[];
  readonly dismissed: readonly PlannerQuestionView[];
} => ({
  open: questions.filter((question) => question.state === "open"),
  answered: questions.filter((question) => question.state === "answered"),
  dismissed: questions.filter((question) => question.state === "withdrawn"),
});

/**
 * The fold's count in words: "2 answered", "1 dismissed", "2 answered · 1 dismissed". Empty
 * when the fold holds nothing.
 */
export const settledQuestionsText = (
  answered: number,
  dismissed: number,
): string =>
  [
    answered > 0 ? `${String(answered)} answered` : "",
    dismissed > 0 ? `${String(dismissed)} dismissed` : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");

/**
 * Waiting notes, then resolved ones, each newest first. A note the goal's end closed
 * (`goal_ended`, ST3c item 16) stays with the waiting ones: no round resolved it, and on an
 * ended goal that list reads "never acted on".
 */
const unresolved = (note: PlannerNoteView): boolean =>
  note.state === "waiting" || note.state === "goal_ended";

export const noteGroups = (
  notes: readonly PlannerNoteView[],
): {
  readonly waiting: readonly PlannerNoteView[];
  readonly resolved: readonly PlannerNoteView[];
} => ({
  waiting: notes.filter(unresolved),
  resolved: notes.filter((note) => !unresolved(note)),
});

/**
 * One note's state in words, from the goal's live channels (fix 1, M1) — the same on
 * Overview and on the chat's card, so the two cannot disagree:
 *
 * - **Waiting for the next round** — with "start one with Plan next" only while the goal
 *   runs and no round does: nothing starts a round by itself yet ("Plan automatically" is
 *   held), a running round refuses Plan next until it ends (slice 4b L2), and a paused or
 *   ended goal starts none at all.
 * - **Being resolved in round N** — a round running now took it.
 * - **Never acted on** — the goal ended with it waiting (ST3c, item 16).
 * - **Adopted** → its intents; **Done** → the butler's intents (item 17); **Declined**,
 *   with the agent's reason.
 */
export interface NoteState {
  readonly tone: "waiting" | "running" | "adopted" | "declined" | "ended";
  /** The pill: "Waiting for the next round", "Adopted", … */
  readonly pill: string;
  /** A line under it, when there is one: what to do, or the planner's reason. */
  readonly detail: string;
}

/** A note its goal's end closed (ST3c, item 16), or one the goal ended over before 0044. */
const NEVER_ACTED_ON: NoteState = {
  tone: "ended",
  pill: "Never acted on",
  detail: "The goal ended before it was acted on.",
};

export const noteState = (
  note: PlannerNoteView,
  goalStatus: GoalStatus | undefined,
  rounds: readonly PlanRoundView[],
  /** The goal is paused because it has never run (bug-forge 5): "start", not "resume". */
  neverStarted = false,
): NoteState => {
  if (note.resolution !== null) {
    // The butler's `done` reads as done, not as the main agent's adoption (ST3c, item 17);
    // it lists its intents the same way.
    return note.resolution.outcome === "adopted"
      ? { tone: "adopted", pill: "Adopted", detail: "" }
      : note.resolution.outcome === "done"
        ? { tone: "adopted", pill: "Done", detail: "" }
        : {
            tone: "declined",
            pill: "Declined",
            detail: note.resolution.reason,
          };
  }
  // Closed by the goal's end (ST3c, item 16): the record says so, whatever the goal reads.
  if (note.state === "goal_ended") return NEVER_ACTED_ON;
  const running = rounds.find(
    (round) =>
      round.status === "running" &&
      note.rounds.some((taken) => taken.roundId === round.roundId),
  );
  if (running !== undefined)
    return {
      tone: "running",
      pill: `Being resolved in round ${String(running.number)}`,
      detail: "",
    };
  if (
    goalStatus !== undefined &&
    goalStatus !== "running" &&
    goalStatus !== "paused"
  )
    return NEVER_ACTED_ON;
  // A round running now that did not take it: Plan next is refused until it ends, so the
  // note waits for the round after it (slice 4b L2).
  const busy = rounds.find((round) => round.status === "running");
  return {
    tone: "waiting",
    pill: "Waiting for the next round",
    detail:
      goalStatus === "running"
        ? busy !== undefined
          ? `Round ${String(busy.number)} is running and did not take it; it waits for the round after round ${String(busy.number)}.`
          : "Start one with Plan next."
        : goalStatus === "paused"
          ? neverStarted
            ? "The goal has not started, so no round starts until you start it."
            : "The goal is paused, so no round starts until it is resumed."
          : "",
  };
};

/**
 * "6 min ago", "2 h ago", and past a day the app's one date form, "yesterday 18:02" (H1;
 * `dates.ts`, bug-forge C2 fix 2, L3); the exact time goes in the element's `title`. A
 * timestamp ahead of this tab's clock — the server's clock a little ahead of the
 * browser's — is "just now".
 */
export const agoText = (at: number, now: number): string => {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return dayText(at, now);
};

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
 * went on to the next round — unless the goal ended over them (ST3c, item 16), and then
 * there was no next round, and the line says what closed them.
 */
export const carriedLine = (carried: readonly RoundNoteView[]): string => {
  const sentence = (
    notes: readonly RoundNoteView[],
    rest: (one: boolean) => string,
  ): string => {
    const names = notes.map((note) => `#${String(note.number)}`).join(", ");
    const one = notes.length === 1;
    return `${one ? "Note" : "Notes"} ${names} ${one ? "was" : "were"} not resolved in this round${rest(one)}.`;
  };
  const closed = carried.filter((note) => note.state === "goal_ended");
  const onward = carried.filter((note) => note.state !== "goal_ended");
  return [
    ...(onward.length === 0
      ? []
      : [
          sentence(
            onward,
            (one) =>
              ` and went on to the next round${
                onward.every((note) => note.state === "waiting")
                  ? `, where ${one ? "it waits" : "they wait"} to be resolved`
                  : ""
              }`,
          ),
        ]),
    ...(closed.length === 0
      ? []
      : [sentence(closed, () => "; the goal ended before it was acted on")]),
  ].join(" ");
};

/** The live kind of a note sent from the goal chat: its card (A9 H2e). */
export const NOTE_SENT_KIND = "plan.note.sent";

/** A note card's number, from its record's headline ("Sent note #3 to the planner"). */
export const noteNumberOf = (headline: string): number | undefined => {
  const found = /#(\d+)/u.exec(headline);
  return found === null ? undefined : Number(found[1]);
};

/**
 * What a chat's note cards can ask the page above them (fix 1, M1): a note's state as the
 * goal's channels say it now, and a way to show it on Overview. A chat with no goal above
 * sets nothing, and its cards show the record alone.
 */
export interface NoteContext {
  readonly open: (number: number) => void;
  /** The note and its state, or `undefined` when the channels are not read (no guess). */
  readonly note: (number: number) =>
    | {
        readonly view: PlannerNoteView;
        readonly state: NoteState;
        /** An adopted note's intents, by their questions where loaded. */
        readonly intents: readonly string[];
      }
    | undefined;
}

const NOTE_CONTEXT = Symbol("planner-note-context");

/** Gives the chat's note cards their state and their link. Call during init. */
export const setNoteContext = (context: NoteContext): void => {
  setContext(NOTE_CONTEXT, context);
};

/** The note context a chat above set, or `undefined`. */
export const noteContext = (): NoteContext | undefined =>
  getContext<NoteContext | undefined>(NOTE_CONTEXT);
