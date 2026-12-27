/**
 * What a round's fallback main agent leaves on its rows (round fallback1, migration 0067),
 * and the one rule that says a safety filter ended a round.
 *
 * A round has one **job**: plan the goal's next step. The main agent holds it. Its fallback
 * holds it only from the moment it said it takes over; a fallback that found nothing
 * declined, or failed before it said, never held it.
 */
import {
  RoundDisposition,
  RoundStop,
  SafetyStop,
  type FallbackJudgement,
  type StageKind,
  type StageStatus,
} from "@bit/contracts";
import { Schema } from "effect";

/** The end a main agent recorded that its fallback has still to check, with its basis. */
export const HeldEnd = Schema.Struct({
  disposition: RoundDisposition,
  rationale: Schema.String,
  close: Schema.Struct({
    findingIds: Schema.optionalKey(Schema.Array(Schema.String)),
    observationIds: Schema.optionalKey(Schema.Array(Schema.String)),
    noFindingReason: Schema.optionalKey(Schema.String),
  }),
});
export type HeldEnd = typeof HeldEnd.Type;

export const HeldEndJson = Schema.fromJsonString(HeldEnd);
export const encodeHeldEnd = Schema.encodeSync(HeldEndJson);

export const SafetyStopsJson = Schema.fromJsonString(Schema.Array(SafetyStop));
export const encodeSafetyStops = Schema.encodeSync(SafetyStopsJson);

export const RoundStopJson = Schema.fromJsonString(RoundStop);
export const encodeRoundStop = Schema.encodeSync(RoundStopJson);

/** A stage as {@link roundStopOf} reads it. */
export interface StageForStop {
  readonly stage: number;
  readonly kind: StageKind;
  readonly status: StageStatus;
  readonly safetyStops: readonly SafetyStop[];
}

/**
 * Whether a main agent's end is held: its round has a fallback whose stage has not ended.
 * One skipped when the round opened (its model is of the main agent's family) checks
 * nothing, so the end takes effect as in a round without one.
 */
export const fallbackWillCheck = (
  stages: readonly Pick<StageForStop, "kind" | "status">[],
): boolean =>
  stages.some(
    (stage) =>
      stage.kind === "fallback" &&
      (stage.status === "waiting" || stage.status === "running"),
  );

/**
 * The stop that ended a round, or `null` when none did.
 *
 * The agent that held the job last decides:
 * - the fallback took over: whether a filter stopped the fallback;
 * - it found nothing declined: nobody was stopped;
 * - it never said, or there is none: whether a filter stopped the main agent. Where that one
 *   left no end at all and the fallback was stopped before it said, the fallback's stop.
 *
 * A stop counts even when the session went on and recorded an end: Claude Code asks its
 * model once more after a stop, and the four rounds this was built for each ended "waiting"
 * that way.
 */
export const roundStopOf = (input: {
  readonly stages: readonly StageForStop[];
  readonly judgement: FallbackJudgement | null;
  readonly mainRecordedEnd: boolean;
}): RoundStop | null => {
  const stopOf = (kind: StageKind): RoundStop | null => {
    const stage = input.stages.find((each) => each.kind === kind);
    const last = stage?.safetyStops.at(-1);
    return stage === undefined || last === undefined
      ? null
      : { stage: stage.stage, kind, words: last.words };
  };
  switch (input.judgement) {
    case "took_over":
      return stopOf("fallback");
    case "nothing_declined":
      return null;
    case null:
      return (
        stopOf("main") ?? (input.mainRecordedEnd ? null : stopOf("fallback"))
      );
  }
};
