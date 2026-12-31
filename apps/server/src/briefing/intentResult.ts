/**
 * Where a non-exploration intent stands, derived (findings loop F5): **the one derivation**
 * the planner's brief, `read_intent` and the browser's intent view all read, so a finding
 * intent cannot be "not confirmed · 2 workers" in one place and something else in another.
 *
 * Nothing here is stored. An intent's status is still the chain's (`completed_positive`,
 * `completed_negative`, `completed_inconclusive`, …), and a result is each attempt's own
 * (`attempts.end_result`). This reads the two together in the kind's words:
 *
 * - a finding intent that completed Negative is **not confirmed**, by as many workers as
 *   reached `markers_absent` in its last run — one "no" is weaker than three;
 * - a fact check that completed Negative *or* Inconclusive is **not confirmed**: the fact
 *   is not refuted, only not confirmed, whichever it was;
 * - any kind held open by an unchecked positive, or by a positive result the triager could
 *   not check, is **triage pending**;
 * - an intent the operator rejected or a planner closed is **withdrawn**: it did not run
 *   out, so it carries no result.
 *
 * Pure: no store, no clock.
 */
import {
  intentInconclusiveReason,
  isIntentCompleted,
  isRefused,
  type AttemptCheck,
  type AttemptResult,
  type InconclusiveReason,
  type IntentKind,
  type IntentResultView,
  type IntentStatus,
} from "@bit/contracts";

/** What of an attempt the derivation reads: its run, and how its worker ended it. */
export interface AttemptEndFacts {
  readonly attemptId: string;
  readonly chainRun: number | null;
  readonly endAt: number | null;
  readonly verdict: string | null;
  readonly result: string | null;
  readonly inconclusiveReason: InconclusiveReason | null;
}

/** The results that say "not confirmed" in each kind's words. */
const NOT_CONFIRMED: ReadonlySet<string> = new Set<AttemptResult>([
  "markers_absent",
  "not_confirmed",
  "not_reproduced",
]);

/**
 * A non-exploration intent's settled state, or `undefined` for an exploration intent — its
 * observations are its answer and its status says the rest.
 */
export const intentResultOf = (input: {
  readonly kind: IntentKind;
  readonly status: IntentStatus;
  /** Every attempt of the intent, in any order. */
  readonly attempts: readonly AttemptEndFacts[];
  /** The intent's standing positive observations, by attempt. */
  readonly positives: readonly {
    readonly observationId: string;
    readonly attemptId: string;
  }[];
  /** Whether a positive of it, or its positive result, is unchecked. */
  readonly triagePending: boolean;
}): IntentResultView | undefined => {
  if (input.kind === "exploration") return undefined;
  const none = { workers: 0, observationIds: [] as string[] };
  if (input.status === "rejected" || input.status === "closed_by_planner")
    return { state: "withdrawn", ...none };
  if (!isIntentCompleted(input.status))
    return {
      state: input.triagePending ? "triage_pending" : "open",
      ...none,
    };

  // Its last run: the one the outcome came from.
  const lastRun = input.attempts.reduce<number | null>(
    (latest, attempt) =>
      attempt.chainRun === null
        ? latest
        : latest === null || attempt.chainRun > latest
          ? attempt.chainRun
          : latest,
    null,
  );
  const run = input.attempts.filter(
    (attempt) => attempt.chainRun === lastRun && attempt.endAt !== null,
  );
  const ids = new Set(run.map((attempt) => attempt.attemptId));

  if (input.status === "completed_positive")
    return {
      state: "confirmed",
      workers: run.filter((attempt) => attempt.verdict === "positive").length,
      observationIds: input.positives
        .filter((positive) => ids.has(positive.attemptId))
        .map((positive) => positive.observationId),
    };

  const reached = run.filter(
    (attempt) => attempt.result !== null && NOT_CONFIRMED.has(attempt.result),
  ).length;
  // A fact check that could not decide is "not confirmed" too: the fact stays as it was.
  if (
    input.status === "completed_negative" ||
    (input.kind === "fact_check" && input.status === "completed_inconclusive")
  )
    return {
      state: "not_confirmed",
      // An end from before results existed still counts as a worker's "no".
      workers:
        reached > 0
          ? reached
          : run.filter(
              (attempt) =>
                attempt.verdict === "negative" ||
                attempt.verdict === "inconclusive",
            ).length,
      observationIds: [],
    };

  const reason = intentInconclusiveReason(
    input.status,
    input.attempts.map((attempt) => ({
      chainRun: attempt.chainRun,
      endAt: attempt.endAt,
      verdict: attempt.verdict,
      inconclusiveReason: attempt.inconclusiveReason,
    })),
  );
  return {
    state: "inconclusive",
    workers: run.filter((attempt) => attempt.verdict === "inconclusive").length,
    observationIds: [],
    ...(reason === undefined ? {} : { inconclusiveReason: reason }),
  };
};

/**
 * One attempt row as {@link intentResultOf} reads it. A refused worker's end is none, unless
 * it is a positive (round workerfb1).
 */
export const attemptEndFacts = (row: {
  readonly id: string;
  readonly chain_run: number | null;
  readonly end_at: number | null;
  readonly end_verdict: string | null;
  readonly end_result: string | null;
  readonly end_inconclusive_reason: InconclusiveReason | null;
  readonly checked: AttemptCheck | null;
}): AttemptEndFacts =>
  isRefused(row.checked) && row.end_verdict !== "positive"
    ? {
        attemptId: row.id,
        chainRun: row.chain_run,
        endAt: null,
        verdict: null,
        result: null,
        inconclusiveReason: null,
      }
    : {
        attemptId: row.id,
        chainRun: row.chain_run,
        endAt: row.end_at,
        verdict: row.end_verdict,
        result: row.end_result,
        inconclusiveReason: row.end_inconclusive_reason,
      };
