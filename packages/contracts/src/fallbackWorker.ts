/**
 * What was found of a worker that ended without a positive, and whether a goal's **fallback
 * worker** runs after it (round workerfb1).
 *
 * A model that declines part of its work and still records Negative used to settle the
 * intent. So each worker's run gets a check, as a main agent's does ({@link StageCheck}): bit
 * labels a safety filter's stop itself, and a small evaluator reads the rest where the goal
 * names a fallback worker. A refused worker's Negative and Inconclusive count for nothing.
 *
 * The fallback is the last worker of the intent's chain. {@link fallbackTurn} is **the one
 * place** that says whether it runs: pure, over how each worker before it ended.
 *
 * Browser-safe.
 */
import { Schema } from "effect";

import {
  INCONCLUSIVE_REASON_LABELS,
  type InconclusiveReason,
} from "./inconclusiveReason";
import { RefusalBy, StageCheck } from "./plan";

/** What was found of one worker's run: the same record a planning stage carries. */
export const AttemptCheck = StageCheck;
export type AttemptCheck = typeof AttemptCheck.Type;

/** Whether a worker's Negative and Inconclusive count for nothing: its model refused. */
export const isRefused = (
  check: Pick<AttemptCheck, "answer"> | null | undefined,
): boolean => check?.answer === "refused";

/**
 * One worker whose refusal left an intent without an answer, as the intent's history and its
 * page name it. The payload of {@link CHAIN_REFUSED_KIND}, one entry a refused attempt.
 */
export const RefusedWorker = Schema.Struct({
  attemptId: Schema.String,
  /** Its place in the chain, 0-based. */
  index: Schema.Int,
  by: RefusalBy,
  /** In the provider's words, or what the evaluator says was refused. */
  words: Schema.String,
  /** The worker's own words the evaluator quoted. */
  quote: Schema.NullOr(Schema.String),
});
export type RefusedWorker = typeof RefusedWorker.Type;

/**
 * An intent's chain ended, no answer of it counts and at least one worker was refused. The
 * intent is open again and waits for the operator, as after `intent.chain.no_result`.
 */
export const CHAIN_REFUSED_KIND = "intent.chain.refused";
/** The fallback worker's turn came, and it runs: the payload says why. */
export const FALLBACK_RUNS_KIND = "intent.fallback.runs";
/** Its turn came, and it does not run: the payload says why. */
export const FALLBACK_SKIPPED_KIND = "intent.fallback.skipped";

/** A refused worker's observation or attempt, wherever an agent reads it. */
export const WORKER_REFUSED_MARK =
  "no answer: its worker's model refused part of the test";

/** What the pages call an intent no worker answered because of a refusal. */
export const NO_ANSWER_REFUSED = "No answer: refused";

/** How one worker of a chain ended, as the fallback's turn is decided from it. */
export type WorkerEnding =
  /** It tested the question and the answer is no. */
  | { readonly _tag: "negative" }
  | {
      readonly _tag: "refused";
      /** The family of the model that refused; `undefined` when it cannot be told. */
      readonly family: string | undefined;
    }
  | {
      readonly _tag: "inconclusive";
      /** Why, or `undefined` for one that named no reason. */
      readonly reason: InconclusiveReason | undefined;
    }
  /** Its attempt ended in an error. */
  | { readonly _tag: "failed" }
  /** Its harness was not ready, so it never ran. */
  | { readonly _tag: "not_started" }
  /** It ended, or was cut off, and recorded nothing that counts. */
  | { readonly _tag: "no_answer" }
  /** The planner, or the operator, stopped it. */
  | { readonly _tag: "stopped" };

/** Another model meets the same wall: what an extra worker would not change. */
const SAME_FOR_ANY_MODEL: ReadonlySet<InconclusiveReason> = new Set([
  "missing_account",
  "no_identity_endpoint",
  "rate_limited",
  "tooling_failure",
]);

export interface FallbackTurn {
  readonly runs: boolean;
  /** A clause for "it ran because …" and "skipped: …". */
  readonly why: string;
}

const inconclusiveWords = (reason: InconclusiveReason | undefined): string =>
  reason === undefined
    ? "inconclusive"
    : `inconclusive (${INCONCLUSIVE_REASON_LABELS[reason].toLowerCase()})`;

/**
 * Whether the fallback worker runs, from how the workers before it ended. The first row that
 * fits decides (the design's table); a positive or a constraint ends the chain before its
 * turn, and the caller never asks then.
 *
 * `family` is the fallback's own model family, `undefined` when its harness does not say. A
 * refusal is by its own family only when both are known: running once too often costs one
 * worker, not running leaves the question unanswered.
 */
export const fallbackTurn = (
  before: readonly WorkerEnding[],
  family: string | undefined,
): FallbackTurn => {
  if (before.some((each) => each._tag === "negative"))
    return {
      runs: false,
      why: "a worker before it tested the question and answered no",
    };
  const refused = before.filter((each) => each._tag === "refused");
  if (family !== undefined && refused.some((each) => each.family === family))
    return {
      runs: false,
      why: `a worker of its own model family (${family}) was refused, so it would be too`,
    };
  if (refused.length > 0)
    return { runs: true, why: "a worker before it was refused" };
  for (const each of before)
    switch (each._tag) {
      case "failed":
        return { runs: true, why: "a worker before it failed" };
      case "not_started":
        return { runs: true, why: "a worker before it could not start" };
      case "no_answer":
        return { runs: true, why: "a worker before it gave no answer" };
      case "inconclusive":
        if (each.reason === undefined || !SAME_FOR_ANY_MODEL.has(each.reason))
          return {
            runs: true,
            why: `a worker before it ended ${inconclusiveWords(each.reason)}`,
          };
        break;
      default:
        break;
    }
  const wall = before.find((each) => each._tag === "inconclusive");
  return {
    runs: false,
    why:
      wall === undefined
        ? "the workers before it were stopped"
        : `another model would meet the same wall: ${inconclusiveWords(wall.reason)}`,
  };
};
