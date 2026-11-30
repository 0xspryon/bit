/**
 * A worker's own end of its attempt (bug-forge C3, A12 W4): the `end_attempt` tool.
 *
 * The worker gives a **verdict** — Positive, Negative or Inconclusive — a one-paragraph
 * **reason**, and, unless the verdict is Positive, a **handoff summary** for the next worker.
 * bit holds it to the orchestrator's rules (plan.md, "Decisions on A12"):
 *
 * - a Positive verdict needs at least one positive observation recorded in this attempt;
 * - a Positive verdict completes the intent; a positive observation alone no longer does;
 * - the next worker continues from this summary (bit's own handoff-summary request is only
 *   the fallback, for a worker that never called this);
 * - during a Pause or End wind-down the verdict is optional: with none, the attempt ends
 *   Paused, with the reason and the summary;
 * - one end per attempt: a retry under the same operation id is answered again, any other
 *   call is refused;
 * - an Inconclusive verdict names why, from a closed list (findings loop F1,
 *   `inconclusiveReason.ts`); any other end — Positive, Negative, or a wind-down's end
 *   without a verdict — must not.
 *
 * Browser-safe.
 */
import { Schema } from "effect";
import {
  INCONCLUSIVE_REASON_PARAMETER,
  InconclusiveReason,
} from "./inconclusiveReason";
import { optionalNoneWord } from "./none";

const EpochMillis = Schema.Finite.annotate({
  description: "Milliseconds since the Unix epoch",
});

/** A worker's verdict on its attempt: the outcome words the Intents tab uses. */
export const AttemptVerdict = Schema.Literals([
  "positive",
  "negative",
  "inconclusive",
]);
export type AttemptVerdict = typeof AttemptVerdict.Type;

/** How long a reason or a summary may be: a paragraph, not a report. */
export const ATTEMPT_END_TEXT_MAX_CHARS = 4_000;

const paragraph = Schema.String.check(
  Schema.isMaxLength(ATTEMPT_END_TEXT_MAX_CHARS),
);

/** What a worker sends, as the store reads it. */
export const EndAttemptInput = Schema.Struct({
  operationId: Schema.String.check(Schema.isNonEmpty()),
  /** Absent or null only during a wind-down: the attempt then ends Paused. */
  verdict: Schema.optional(Schema.NullOr(AttemptVerdict)),
  /**
   * Why the verdict is inconclusive (findings loop F1): required with `inconclusive`,
   * refused with any other verdict and with none. Absent, null and the word "null" all
   * read as absent (`optionalNoneWord`).
   */
  inconclusiveReason: optionalNoneWord(InconclusiveReason, {
    description: INCONCLUSIVE_REASON_PARAMETER,
  }),
  reason: paragraph,
  /** Required unless the verdict is positive. */
  handoffSummary: Schema.optional(Schema.NullOr(paragraph)),
});
export type EndAttemptInput = typeof EndAttemptInput.Type;

/** The tool's arguments: {@link EndAttemptInput} in snake_case. */
export const EndAttemptInputWire = EndAttemptInput.pipe(
  Schema.encodeKeys({
    operationId: "operation_id",
    inconclusiveReason: "inconclusive_reason",
    handoffSummary: "handoff_summary",
  }),
);

/** What the worker is answered. */
export const EndAttemptResult = Schema.Struct({
  attemptId: Schema.String,
  verdict: Schema.NullOr(AttemptVerdict),
  endedAt: EpochMillis,
  /** A retry under an operation id already answered: nothing was written again. */
  replayed: Schema.Boolean,
  /** What happens now, in a sentence the worker reads. */
  next: Schema.String,
});
export type EndAttemptResult = typeof EndAttemptResult.Type;

export const EndAttemptResultWire = EndAttemptResult.pipe(
  Schema.encodeKeys({ attemptId: "attempt_id", endedAt: "ended_at" }),
);

/** An attempt's own end, as its views show it (H4b, A12 W4, `read_attempt`, the briefing). */
export const AttemptEndView = Schema.Struct({
  /** Null for an end without a verdict during a wind-down: the attempt ended Paused. */
  verdict: Schema.NullOr(AttemptVerdict),
  /**
   * Why an inconclusive verdict is inconclusive (findings loop F1). Absent for any other
   * end, and for an inconclusive one made before migration `0031`.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  reason: Schema.String,
  /** Null for a positive verdict, which completes the intent and hands nothing on. */
  summary: Schema.NullOr(Schema.String),
  at: EpochMillis,
});
export type AttemptEndView = typeof AttemptEndView.Type;

/**
 * What the worker is told comes next, by verdict. bit ends its session after a short grace,
 * or at its next tool call (bug-forge C3 fix 1, M1).
 */
export const attemptEndNext = (verdict: AttemptVerdict | null): string =>
  verdict === "positive"
    ? "Your attempt has ended Positive, which completes the intent. Say your last words now and call no more tools: bit ends your session within seconds, and at once if you start another tool call."
    : verdict === null
      ? "Your attempt has ended without a verdict while the goal winds down: it ends Paused, and the worker that resumes it starts from your summary. Say your last words now and call no more tools: bit ends your session within seconds, and at once if you start another tool call."
      : `Your attempt has ended ${verdict === "negative" ? "Negative" : "Inconclusive"}. The next worker on this intent, if there is one, continues from your summary. Say your last words now and call no more tools: bit ends your session within seconds, and at once if you start another tool call.`;
