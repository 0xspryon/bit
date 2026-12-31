/**
 * Whether a worker's model refused part of its test, as the run supervisor asks it (round
 * workerfb1): what bit can tell from the attempt's row, and the tag of the worker evaluator.
 * The tag is apart from its implementation (`workerCheck.ts`) for `triageApi.ts`'s reason:
 * that one needs the supervisor's endpoints, and the supervisor asks it.
 */
import {
  INCONCLUSIVE_REASON_LABELS,
  modelFamilyOf,
  realModelOf,
  type AttemptCheck,
} from "@bit/contracts";
import { Context, type Effect } from "effect";

import type { HarnessResolver } from "../harness/resolver";
import type { AttemptRow } from "../persistence/store";
import { attemptEndOf } from "./workerChain";

export class WorkerChecks extends Context.Service<
  WorkerChecks,
  {
    /**
     * One run of the evaluator on a settled attempt. Its answer, when it gives one, is on
     * the attempt's row; this answers why there is none, or null. Interruptible: its
     * session, registration and credential go with it.
     */
    readonly run: (
      targetId: string,
      attemptId: string,
    ) => Effect.Effect<string | null>;
  }
>()("bit/run/WorkerChecks") {}

/**
 * The refusal bit saw itself, or `undefined` when somebody has to read the run to say: a
 * provider's safety filter stopped an answer, and the worker recorded no end after it.
 *
 * A worker that recorded its end was not stopped by it: Claude Code can be stopped, take
 * another model by itself and finish the job, and a stop after the end took only its last
 * words. The settled attempt alone is asked, since bit reminds a worker that stopped without
 * an end, and it may record one then.
 */
export const seenWorkerRefusal = (
  row: Pick<AttemptRow, "safety_stops" | "end_at">,
): AttemptCheck | undefined => {
  const stop = row.safety_stops.at(-1);
  return stop === undefined || row.end_at !== null
    ? undefined
    : { answer: "refused", by: "filter", words: stop.words, quote: null };
};

/**
 * An attempt whose run says nothing about its model: it was stopped, its goal's pause ended
 * it, it was cut off, or it never started. Neither bit nor the evaluator labels it.
 */
export const wasCutShort = (
  row: Pick<
    AttemptRow,
    "status" | "stopped_at" | "wind_down_at" | "wind_down_why" | "start_refusal"
  >,
): boolean =>
  row.stopped_at !== null ||
  row.start_refusal !== null ||
  (row.wind_down_at !== null && row.wind_down_why !== "compactions") ||
  ((row.status === "interrupted" || row.status === "uncertain") &&
    row.wind_down_at === null);

/** How the attempt ended, in the one sentence of the evaluator's message that is bit's. */
export const workerEndedLine = (
  row: AttemptRow,
  /** What triage took away of its positive, when it did. */
  dismissed: string | null,
): string => {
  const end = attemptEndOf(row);
  const how =
    end === undefined
      ? row.status === "failed"
        ? "Its session failed before it recorded an end."
        : "It stopped without recording an end."
      : end.verdict === "positive"
        ? "It ended Positive, and that positive was dismissed afterwards, so it does not count."
        : end.verdict === "negative"
          ? "It ended Negative."
          : end.verdict === "inconclusive"
            ? `It ended Inconclusive${
                end.inconclusiveReason === undefined
                  ? ""
                  : ` (${INCONCLUSIVE_REASON_LABELS[end.inconclusiveReason].toLowerCase()})`
              }.`
            : "It ended without a verdict.";
  return dismissed === null ? how : `${how} Why it was dismissed: ${dismissed}`;
};

/**
 * The family of the model an attempt ran, or `undefined` when its harness does not say. Pi
 * names a model outright; Claude Code's list says what each of its choices runs.
 */
export const ranFamily = (
  resolver: HarnessResolver["Service"],
  row: Pick<AttemptRow, "harness_instance_id" | "model_id">,
): string | undefined => {
  const listing = resolver.instances.find(
    (each) => each.instance.instanceId === row.harness_instance_id,
  );
  const real =
    listing?.instance.driver === "pi"
      ? row.model_id
      : realModelOf(listing?.instance.models ?? [], row.model_id);
  return real === undefined ? undefined : modelFamilyOf(real);
};
