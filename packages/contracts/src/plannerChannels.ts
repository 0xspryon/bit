/**
 * The two channels between the operator and the planner (goal-loop slice 4b, A9 H1, H1e,
 * H2e, H3, H5): **planner questions** — what a round's main agent asks the operator with
 * `ask_operator` — and **planner notes** — ideas the operator sends the planner from the goal
 * chat with the goal agent's `send_planner_note`.
 *
 * A naming rule worth keeping: the graph's **open questions** (`list_open_questions`, a
 * briefing's untested dimensions) are something else entirely. Everything here says
 * "planner question", never "open question".
 *
 * ## Questions never block anything
 *
 * An open question holds no round back and no intent. It is shown on Overview with
 * **Answer**, puts "Needs you" on the goal (`needsYou.ts` on the server), and
 * is listed in the next round's briefing marked "do not ask again". Answered, it is listed
 * there as settled. The operator can **Reopen** an answered question; the earlier answer is
 * kept in {@link PlannerQuestionView.earlierAnswers}. The operator can also **Dismiss** an
 * open question that became moot (round uata): it is `withdrawn`, and no longer asked.
 *
 * ## Notes are resolved by the main agent, and only by it
 *
 * A note is `waiting` from the moment its row is written until a main agent's
 * `resolve_planner_note` succeeds: `adopted` naming intents of this goal, or `declined` with
 * a reason. A round takes the notes that were waiting **when it started** and keeps that set
 * fixed; a note sent while a round runs waits for the next one. A round that ends with any of
 * its notes unresolved — stopped, failed, a skipped main stage, a restart — leaves them
 * `waiting` for the next round: they are never lost, and its Planner entry says so.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/** The most questions one round's main agent may ask the operator. */
export const PLANNER_QUESTIONS_PER_ROUND = 2;

/** The longest note text the goal agent may send, in characters. */
export const PLANNER_NOTE_MAX_CHARS = 4_000;

/* ── Planner questions ───────────────────────────────────────────────────── */

/**
 * - `open` — asked, not answered; never holds anything back.
 * - `answered` — the goal agent recorded the answer the operator confirmed.
 * - `withdrawn` — no longer asked: the operator dismissed it on Overview because it became
 *   moot (round uata, UAT item 4). It leaves the open count and Needs you, the
 *   next briefing does not list it, and the planner may ask it again.
 */
export const PlannerQuestionState = Schema.Literals([
  "open",
  "answered",
  "withdrawn",
]);
export type PlannerQuestionState = typeof PlannerQuestionState.Type;

/** One answer a question received: what was confirmed, by whom, where and when. */
export const PlannerQuestionAnswerView = Schema.Struct({
  /** The goal agent's paraphrase, as the operator confirmed it. */
  answer: Schema.String,
  /**
   * Who confirmed it. The operator, in the goal agent's dock question, which is prompt-level:
   * this record is what makes it reviewable. Or, while the goal was in YOLO mode, the agent
   * of a round that answered it for them (round yolo1).
   */
  confirmedBy: Schema.Literals(["operator", "main", "fallback"]),
  /** That agent's round, by its number; absent for the operator's own answer. */
  roundNumber: Schema.optionalKey(Schema.Int),
  /** The goal-chat session it was settled in, when known. */
  harnessSessionId: Schema.NullOr(Schema.String),
  /** That chat's title, as its harness names it, when it has one (fix 1). */
  chatTitle: Schema.NullOr(Schema.String),
  answeredAt: EpochMillis,
  /** When the operator reopened the question, for an earlier answer; null for the current one. */
  reopenedAt: Schema.NullOr(EpochMillis),
});
export type PlannerQuestionAnswerView = typeof PlannerQuestionAnswerView.Type;

/** One planner question, as Overview and the briefing read it. */
export const PlannerQuestionView = Schema.Struct({
  questionId: Schema.String,
  goalId: Schema.String,
  /** Its place among the goal's questions, from 1. */
  number: Schema.Int,
  /** The question, in the main agent's words. */
  question: Schema.String,
  /** The answers it suggested, in order; may be empty. */
  suggestedAnswers: Schema.Array(Schema.String),
  /** Why it asks: what the answer changes. */
  why: Schema.String,
  /** Intents of this goal it concerns; may be empty. */
  intentIds: Schema.Array(Schema.String),
  /** The round and chain stage that asked it. */
  roundId: Schema.String,
  roundNumber: Schema.Int,
  stage: Schema.Int,
  askedAt: EpochMillis,
  state: PlannerQuestionState,
  /** The current answer while `answered`; null otherwise. */
  answer: Schema.NullOr(PlannerQuestionAnswerView),
  /** Answers given before a Reopen, oldest first. */
  earlierAnswers: Schema.Array(PlannerQuestionAnswerView),
});
export type PlannerQuestionView = typeof PlannerQuestionView.Type;

/* ── Planner notes ───────────────────────────────────────────────────────── */

/**
 * - `waiting` — sent, and not yet resolved. Waiting for the next round, or taken by a round
 *   that is running now.
 * - `adopted` — a main agent adopted it, naming intents of this goal.
 * - `declined` — a main agent (or the round's butler) declined it, saying why.
 * - `done` — the round's butler carried it out, naming intents (ST3c, item 17): housekeeping
 *   the butler acted on, not the main agent's adoption.
 * - `goal_ended` — the goal ended while it waited (ST3c, item 16); no round resolved it.
 */
export const PlannerNoteState = Schema.Literals([
  "waiting",
  "adopted",
  "declined",
  "done",
  "goal_ended",
]);
export type PlannerNoteState = typeof PlannerNoteState.Type;

/** How a note was resolved: by which round, with what, and why. */
export const PlannerNoteResolutionView = Schema.Struct({
  outcome: Schema.Literals(["adopted", "declined", "done"]),
  /** The agent's reason. Required for `declined`; may be empty otherwise. */
  reason: Schema.String,
  /** The intents it was adopted as, or the butler's for `done`; empty for `declined`. */
  intentIds: Schema.Array(Schema.String),
  roundId: Schema.String,
  roundNumber: Schema.Int,
  resolvedAt: EpochMillis,
});
export type PlannerNoteResolutionView = typeof PlannerNoteResolutionView.Type;

/** One planner note, as Overview and the Planner tab read it. */
export const PlannerNoteView = Schema.Struct({
  noteId: Schema.String,
  goalId: Schema.String,
  /** "Note #3": its place among the goal's notes, from 1. */
  number: Schema.Int,
  /** The note, as the goal agent restated it and the operator confirmed it. */
  text: Schema.String,
  /** Intents the goal agent said it concerns; may be empty. */
  intentIds: Schema.Array(Schema.String),
  /** The goal-chat session it was sent from, when known. */
  harnessSessionId: Schema.NullOr(Schema.String),
  /** That chat's title, as its harness names it, when it has one (fix 1). */
  chatTitle: Schema.NullOr(Schema.String),
  sentAt: EpochMillis,
  state: PlannerNoteState,
  /** Set once a round resolved it, and only then: null while `waiting` and for `goal_ended`. */
  resolution: Schema.NullOr(PlannerNoteResolutionView),
  /** The rounds that took it, oldest first: more than one when a round ended without resolving it. */
  rounds: Schema.Array(
    Schema.Struct({ roundId: Schema.String, roundNumber: Schema.Int }),
  ),
});
export type PlannerNoteView = typeof PlannerNoteView.Type;

/** A goal's planner questions and notes, newest first, as Overview reads them. */
export const GoalPlannerChannelsView = Schema.Struct({
  goalId: Schema.String,
  questions: Schema.Array(PlannerQuestionView),
  notes: Schema.Array(PlannerNoteView),
});
export type GoalPlannerChannelsView = typeof GoalPlannerChannelsView.Type;

/**
 * One note a round took, as its Planner entry names it (H3's "notes: #3"): `waiting` while it
 * is unresolved, and after the round ended without resolving it — it went on to the next
 * round. `resolvedHere` says whether this round is the one that resolved it.
 */
export const RoundNoteView = Schema.Struct({
  noteId: Schema.String,
  number: Schema.Int,
  state: PlannerNoteState,
  resolvedHere: Schema.Boolean,
});
export type RoundNoteView = typeof RoundNoteView.Type;

/**
 * Why Answer or Reopen on a planner question was refused (a `409`), with the server's
 * sentence:
 *
 * - `unknown_question` — this goal has no such question;
 * - `not_open` — Answer on a question that is not open (answered or withdrawn);
 * - `not_answered` — Reopen on a question that has no answer to reopen;
 * - `goal_ended` — the goal is over, so nothing is asked or answered under it any more;
 * - `already_sent` — Answer's brief for this question is already in the goal chat's current
 *   conversation and no answer is recorded yet: a second Answer would deliver it twice.
 */
export class PlannerQuestionRefused extends Schema.TaggedError<PlannerQuestionRefused>()(
  "PlannerQuestionRefused",
  {
    questionId: Schema.String,
    reason: Schema.Literals([
      "unknown_question",
      "not_open",
      "not_answered",
      "goal_ended",
      "already_sent",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}
