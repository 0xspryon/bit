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
 *   without a verdict — must not;
 * - on any intent but an exploration one, the **result** travels beside the verdict in the
 *   one field its kind names (findings loop F5, `intentKind.ts`): it is not an
 *   observation, and a field of another kind is refused naming the right one.
 *
 * Browser-safe.
 */
import { Schema } from "effect";
import {
  INCONCLUSIVE_REASON_PARAMETER,
  GivenInconclusiveReason,
  InconclusiveReason,
} from "./inconclusiveReason";
import {
  AttemptResult,
  FactCheckResult,
  FindingResult,
  MarkerResult,
  RESULT_FIELD_PARAMETERS,
  VerificationResult,
} from "./intentKind";
import { optionalNone, optionalNoneId, optionalNoneWord } from "./none";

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

/** The `constraint_id` parameter's own description. */
export const CONSTRAINT_ID_PARAMETER =
  "Only with inconclusive_reason constraint_prohibited: the id of the approved constraint that forbids what the test needs, as your CONSTRAINTS list or read_constraints prints it. Left out otherwise.";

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
  inconclusiveReason: optionalNoneWord(GivenInconclusiveReason, {
    description: INCONCLUSIVE_REASON_PARAMETER,
  }),
  /**
   * The approved constraint that forbids what the test needs (surface tree ST3b-2):
   * required with the reason `constraint_prohibited`, refused with any other end.
   */
  constraintId: optionalNoneId(Schema.String, {
    description: CONSTRAINT_ID_PARAMETER,
  }),
  reason: paragraph,
  /** Required unless the verdict is positive. */
  handoffSummary: Schema.optional(Schema.NullOr(paragraph)),
  /*
   * The result, beside the verdict (findings loop F5): the one field the intent's kind
   * names, flat and optional. Which is required and which refused is the store's to say,
   * in a sentence the worker reads (`endResultProblem`), never the decoder's.
   */
  findingResult: optionalNoneWord(FindingResult, {
    description: RESULT_FIELD_PARAMETERS.finding_result,
  }),
  factCheckResult: optionalNoneWord(FactCheckResult, {
    description: RESULT_FIELD_PARAMETERS.fact_check_result,
  }),
  verificationResult: optionalNoneWord(VerificationResult, {
    description: RESULT_FIELD_PARAMETERS.verification_result,
  }),
  /** What the worker saw of each declared marker; with `findingResult` only. */
  markerResults: optionalNone(Schema.Array(MarkerResult), {
    description:
      'Only on a finding intent: one entry per marker your task declares, as { "marker": "P1", "result": "observed" | "not_observed" | "not_checked", "note": "<what you saw, naming the request>" }.',
  }),
});
export type EndAttemptInput = typeof EndAttemptInput.Type;

/** The tool's arguments: {@link EndAttemptInput} in snake_case. */
export const EndAttemptInputWire = EndAttemptInput.pipe(
  Schema.encodeKeys({
    operationId: "operation_id",
    inconclusiveReason: "inconclusive_reason",
    constraintId: "constraint_id",
    handoffSummary: "handoff_summary",
    findingResult: "finding_result",
    factCheckResult: "fact_check_result",
    verificationResult: "verification_result",
    markerResults: "marker_results",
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
  /**
   * The constraint an end `constraint_prohibited` named (surface tree ST3b-2), with its rule
   * as it reads now; `rule` is null for one the operator deleted since — "a deleted
   * constraint". Absent for any other end.
   */
  constraint: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, rule: Schema.NullOr(Schema.String) }),
  ),
  reason: Schema.String,
  /** Null for a positive verdict, which completes the intent and hands nothing on. */
  summary: Schema.NullOr(Schema.String),
  at: EpochMillis,
  /**
   * The result it gave beside the verdict (findings loop F5); absent on an exploration
   * intent, on a finding intent's positive end, and on an end made before results existed.
   */
  result: Schema.optionalKey(AttemptResult),
  /** What it saw of each declared marker, for a finding intent's end that reported them. */
  markerResults: Schema.optionalKey(Schema.Array(MarkerResult)),
  /**
   * The operator fact this end disagreed with an earlier version of (surface tree ST4 fix 1):
   * the fact's words changed while the check ran, so the fact was not marked. Absent for
   * any other end.
   */
  outdatedFactId: Schema.optionalKey(Schema.String),
});
export type AttemptEndView = typeof AttemptEndView.Type;

/** What an end that disagreed with an earlier version of a fact says of it (ST4 fix 1). */
export const outdatedFactLine = (factId: string): string =>
  `It disagreed with an earlier version of fact ${factId}: the operator changed the fact while this check ran, so the fact is not marked.`;

const LAST_WORDS =
  "Say your last words now and call no more tools: bit ends your session within seconds, and at once if you start another tool call.";

/**
 * What holds an intent open when an attempt of it ends, as a sentence without its full
 * stop, or `undefined` when nothing does: positives nobody has triaged yet, a report still
 * under review, a report that could not be checked and waits for the operator — each said
 * as what it is (F6b-2 review 1, L4).
 *
 * `reader` is who reads it: the worker, as its attempt ends ("A report of this intent
 * waits for the operator's decision"), or the operator, in the intent's history afterwards
 * ("a report of the intent waited for your decision").
 */
export const intentHeldWords = (
  awaitingTriage: number,
  reports: { readonly underReview: number; readonly withOperator: number },
  reader: "worker" | "operator" = "worker",
): string | undefined => {
  const past = reader === "operator";
  const intent = past ? "the intent" : "this intent";
  const of = (count: number, one: string, many: string): string =>
    count === 1
      ? `a ${one} of ${intent}`
      : `${String(count)} ${many} of ${intent}`;
  const be = (count: number): string =>
    count === 1 ? (past ? "was" : "is") : past ? "were" : "are";
  const holding: { readonly words: string; readonly until: string }[] = [];
  if (awaitingTriage > 0)
    holding.push({
      words: `${of(awaitingTriage, "positive", "positives")} ${be(awaitingTriage)} still awaiting triage`,
      until: awaitingTriage === 1 ? "it is checked" : "they are checked",
    });
  if (reports.underReview > 0)
    holding.push({
      words: `${of(reports.underReview, "report", "reports")} ${be(reports.underReview)} still under review`,
      until:
        reports.underReview === 1
          ? "its verdict is in"
          : "their verdicts are in",
    });
  if (reports.withOperator > 0)
    holding.push({
      // Its triage or its review failed, whichever it was: "could not be checked".
      words: `${of(reports.withOperator, "report", "reports")} could not be checked and ${past ? "waited" : reports.withOperator === 1 ? "waits" : "wait"} for ${past ? "your" : "the operator's"} decision`,
      until: `${past ? "you decide" : "the operator decides"} ${reports.withOperator === 1 ? "it" : "them"}`,
    });
  const [first] = holding;
  if (first === undefined) return undefined;
  const words = `${holding.map((each) => each.words).join(", and ")}, so the intent stays open until ${holding.length === 1 ? first.until : "each is settled"}`;
  return past ? words : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/**
 * What the worker is told comes next, by verdict. bit ends its session after a short grace,
 * or at its next tool call (bug-forge C3 fix 1, M1).
 *
 * `awaitingTriage` is how many positives of the intent nobody has checked yet (findings
 * loop F4). While there is one the intent is **held open**: a Positive verdict does not
 * complete it and no next worker starts, until each is settled. The answer used to say
 * "which completes the intent" regardless (F4 review 1, N1); it says what is true.
 *
 * `reports` is how many **reports** of the intent hold it the same way (findings loop
 * F6b-1), said as what they are (F6b-2 review 1, L4): one still under review, or one that
 * could not be checked and waits for the operator's decision. Neither is a positive awaiting
 * triage, and no re-triage moves it.
 *
 * `windDownWhy` is why the **attempt** is winding down, when it is. An end without a
 * verdict is allowed only then, and what follows depends on whose wind-down it is: the
 * goal's leaves the intent Paused, while bit's own — for the session's compactions
 * (`"compactions"`, findings loop PC) — goes straight on to the next worker. The answer
 * used to describe both as the goal's (PC review 1, PC-4).
 */
export const attemptEndNext = (
  verdict: AttemptVerdict | null,
  awaitingTriage = 0,
  windDownWhy: string | null = null,
  /** It ended inconclusive `constraint_prohibited`: its chain ends here (ST3c, item 13). */
  prohibited = false,
  reports: {
    readonly underReview: number;
    readonly withOperator: number;
  } = { underReview: 0, withOperator: 0 },
): string => {
  const held = intentHeldWords(awaitingTriage, reports);
  const positiveThen =
    awaitingTriage > 0
      ? "if a positive of yours stands"
      : "if the report is accepted";
  if (verdict === "positive")
    return held === undefined
      ? `Your attempt has ended Positive, which completes the intent. ${LAST_WORDS}`
      : `Your attempt has ended Positive. ${held}: it completes then, ${positiveThen}. ${LAST_WORDS}`;
  if (verdict === null)
    return windDownWhy === "compactions"
      ? `Your attempt has ended without a verdict: bit ended it because your session compacted again after bit asked you to hand off. The goal is not winding down: the next worker on this intent, if there is one, starts now in a fresh session and continues from your summary. ${LAST_WORDS}`
      : `Your attempt has ended without a verdict while the goal winds down: it ends Paused, and the worker that resumes it starts from your summary. ${LAST_WORDS}`;
  if (verdict === "inconclusive" && prohibited)
    return `Your attempt has ended Inconclusive: a constraint prohibits the way on. No later worker on this intent runs while it stands — each would meet the same rule — so ${held === undefined ? "the intent takes its outcome now" : `the intent takes its outcome once checked. ${held}`}. ${LAST_WORDS}`;
  return `Your attempt has ended ${verdict === "negative" ? "Negative" : "Inconclusive"}. ${
    held === undefined
      ? "The next worker on this intent, if there is one, continues from your summary."
      : `${held}; after that the next worker on it, if there is one, continues from your summary.`
  } ${LAST_WORDS}`;
};
