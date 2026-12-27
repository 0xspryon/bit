/**
 * What is kept of the agents that plan a round where a goal names a fallback main agent
 * (round fallback1, migration 0067), and the one rule that says a round was stopped.
 *
 * Such a round's chain ends in four stages: the main agent, its evaluator, the fallback and
 * the fallback's evaluator. Each agent that plans keeps two things on its own row:
 *
 * - its **recorded end**, which is held: it takes effect only once the agent was found not
 *   refused, or could not be looked at;
 * - its **check**, written once: by bit where it saw the refusal itself, else by the
 *   evaluator.
 *
 * So the round's own disposition is the last such agent's, and what the other recorded stays
 * readable beside it.
 */
import {
  RoundDisposition,
  RoundStop,
  SafetyStop,
  StageCheck,
  type StageKind,
} from "@bit/contracts";
import { Schema } from "effect";

/** The end an agent recorded, held until it was looked at, with a close's basis. */
export const HeldEnd = Schema.Struct({
  disposition: RoundDisposition,
  rationale: Schema.String,
  close: Schema.Struct({
    findingIds: Schema.optionalKey(Schema.Array(Schema.String)),
    observationIds: Schema.optionalKey(Schema.Array(Schema.String)),
    noFindingReason: Schema.optionalKey(Schema.String),
  }),
  /** The constraint a pause named (round savepause1), when it named one. */
  constraintId: Schema.optionalKey(Schema.String),
});
export type HeldEnd = typeof HeldEnd.Type;

export const HeldEndJson = Schema.fromJsonString(HeldEnd);
export const encodeHeldEnd = Schema.encodeSync(HeldEndJson);

export const StageCheckJson = Schema.fromJsonString(StageCheck);
export const encodeStageCheck = Schema.encodeSync(StageCheckJson);

export const SafetyStopsJson = Schema.fromJsonString(Schema.Array(SafetyStop));
export const encodeSafetyStops = Schema.encodeSync(SafetyStopsJson);

export const RoundStopJson = Schema.fromJsonString(RoundStop);
export const encodeRoundStop = Schema.encodeSync(RoundStopJson);

/** A stage as the rules here read it. */
export interface CheckedStage {
  readonly stage: number;
  readonly kind: StageKind;
  readonly safetyStops: readonly SafetyStop[];
  readonly check: StageCheck | null;
}

/**
 * Whether a round holds the ends its agents record: it has an evaluator, which every round
 * of a goal with a fallback main agent has, whether or not that fallback can run.
 */
export const holdsEnds = (
  stages: readonly Pick<CheckedStage, "kind">[],
): boolean => stages.some((stage) => stage.kind === "evaluator");

/** Whether an agent was found to have done its work, or stands because nobody could look. */
export const stands = (check: StageCheck | null | undefined): boolean =>
  check !== null && check !== undefined && check.answer !== "refused";

/** Whether somebody planned the round to its end, in a round that holds its ends. */
export const roundStands = (
  stages: readonly Pick<CheckedStage, "check">[],
): boolean => stages.some((stage) => stands(stage.check));

/**
 * The refusal that ended a round, or `null` when none did.
 *
 * - **No fallback set:** the main agent's last safety stop. It counts even when the session
 *   went on and recorded an end: Claude Code asks its model once more after a stop, and the
 *   four rounds this was built for each ended "waiting" that way. What a model says in its
 *   own words is not seen here, since nobody looks.
 * - **With one:** nothing where an agent's work stands. Else the last agent that a filter or
 *   the model itself refused. Where all that went wrong is a harness, a quota or a missing
 *   end, nobody refused: the round is `uncertain`, as it always was.
 */
export const roundStopOf = (
  stages: readonly CheckedStage[],
): RoundStop | null => {
  if (!holdsEnds(stages)) {
    const main = stages.find((stage) => stage.kind === "main");
    const last = main?.safetyStops.at(-1);
    return main === undefined || last === undefined
      ? null
      : {
          stage: main.stage,
          kind: main.kind,
          by: "filter",
          words: last.words,
          quote: null,
        };
  }
  if (roundStands(stages)) return null;
  for (const { stage, kind, check } of [...stages].reverse())
    if (check?.by === "filter" || check?.by === "model")
      return {
        stage,
        kind,
        by: check.by,
        words: check.words,
        quote: check.quote,
      };
  return null;
};
