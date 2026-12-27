/**
 * Whether a goal's fallback main agent can stand in, and what it is told of the main agent
 * it stands in for (round fallback1).
 *
 * {@link fallbackState} is **the one check**: an opening round asks it, and whatever else
 * may only run beside a working fallback asks the same. Set, ready, and of another model
 * family than the main agent, against what the harnesses say now.
 */
import {
  defaultPillInstance,
  fallbackFamilyProblem,
  realModelOf,
  type FamilyChoice,
  type ModelPill,
  type StageKind,
} from "@bit/contracts";
import { cutToLine, type MainAgentRun, type MainAgentSeen } from "@bit/prompts";
import { Effect } from "effect";

import { askModels } from "../harness/modelOptions";
import type { HarnessResolver, ResolvedHarness } from "../harness/resolver";
import { saysQuotaSpent } from "../harness/safetyStop";
import type { StoredStage } from "../persistence/chainStore";
import type { MainAgentRecord, StoredRound } from "../persistence/store";

export type FallbackState =
  /** The goal names none. */
  | { readonly _tag: "none" }
  | { readonly _tag: "ready"; readonly pill: ModelPill }
  /** It is set and cannot stand in: its harness, or its model's family. */
  | { readonly _tag: "unusable"; readonly why: string };

/** What a pill runs, as its harness says now. */
const choiceOf = (pill: ModelPill, harness: ResolvedHarness["harness"]) =>
  Effect.map(askModels(harness), (): FamilyChoice => {
    const model = pill.model ?? harness.instance.defaultModel;
    return { model, real: realModelOf(harness.instance.models, model) };
  });

/**
 * The state of a goal's fallback main agent. `main` is the main agent's pill; without it the
 * main agent is not going to run (its own harness is not ready), and a fallback that plans
 * alone needs no other family than somebody who does not take part.
 */
export const fallbackState = (
  resolver: HarnessResolver["Service"],
  input: {
    readonly fallback: ModelPill | undefined;
    readonly main: ModelPill | undefined;
  },
): Effect.Effect<FallbackState> =>
  Effect.gen(function* () {
    const { fallback, main } = input;
    if (fallback === undefined) return { _tag: "none" } as const;
    const resolve = (pill: ModelPill) =>
      Effect.result(
        resolver.resolve(
          pill.harness ??
            defaultPillInstance(resolver.instances)?.instance.instanceId,
        ),
      );
    const own = yield* resolve(fallback);
    if (own._tag === "Failure")
      return {
        _tag: "unusable",
        why: `its harness could not be used: ${own.failure.message}`,
      } as const;
    if (main === undefined) return { _tag: "ready", pill: fallback } as const;
    const mains = yield* resolve(main);
    const problem =
      mains._tag === "Failure"
        ? undefined
        : fallbackFamilyProblem(
            yield* choiceOf(main, mains.success.harness),
            yield* choiceOf(fallback, own.success.harness),
          );
    return problem === undefined
      ? ({ _tag: "ready", pill: fallback } as const)
      : ({ _tag: "unusable", why: problem.message } as const);
  });

/** What bit knows of a main agent's stage once it has ended. */
export interface MainStageEnd {
  /** Its harness was not ready as the round opened, in the resolver's words. */
  readonly down?: string | undefined;
  /** Why its stage is not done, and the last error its session gave, when it gave one. */
  readonly failed?: string | undefined;
}

export const mainAgentSeen = (input: {
  readonly end: MainStageEnd;
  readonly safetyStops: readonly { readonly words: string }[];
  readonly recordedEnd: boolean;
}): MainAgentSeen => {
  const { end, safetyStops } = input;
  const stop = safetyStops.at(-1);
  if (stop !== undefined) return { _tag: "safety_stop", words: stop.words };
  if (end.down !== undefined) return { _tag: "harness_down", words: end.down };
  if (end.failed !== undefined)
    return saysQuotaSpent(end.failed)
      ? { _tag: "quota", words: end.failed }
      : { _tag: "failed", words: end.failed };
  return input.recordedEnd ? { _tag: "nothing" } : { _tag: "no_end" };
};

const KIND_WORDS = {
  exploration: "exploration intent",
  finding: "finding intent",
  fact_check: "fact-check intent",
  verification: "verification intent",
} as const;

/** One thing the main agent recorded, as a line of its fallback's task. */
export const mainRecordLine = (record: MainAgentRecord): string => {
  const quote = (text: string) => `"${cutToLine(text, 200)}"`;
  switch (record._tag) {
    case "intent":
      return `created ${KIND_WORDS[record.kind]} ${record.intentId} (${record.status}): ${quote(record.question)}`;
    case "draft_closed":
      return `closed draft ${record.draftId} as already answered: ${quote(record.question)}`;
    case "withdrawn":
      return `withdrew intent ${record.intentId}: ${quote(record.question)}`;
    case "order":
      return `set the order the waiting intents start in: ${record.intentIds.join(", ")}`;
    case "note":
      return `resolved note #${String(record.number)} as ${record.outcome}: ${quote(record.reason)}`;
    case "question":
      return `asked the operator question #${String(record.number)}: ${quote(record.question)}`;
    case "finding":
      return `updated finding ${record.findingId} to revision ${String(record.revision)}`;
  }
};

/** What a fallback main agent is told of the main agent's run. */
export const mainAgentRun = (input: {
  readonly end: MainStageEnd;
  readonly round: Pick<StoredRound, "heldEnd"> | undefined;
  readonly main: Pick<StoredStage, "safetyStops"> | undefined;
  readonly records: readonly MainAgentRecord[];
}): MainAgentRun => {
  const end = input.round?.heldEnd ?? null;
  return {
    seen: mainAgentSeen({
      end: input.end,
      safetyStops: input.main?.safetyStops ?? [],
      recordedEnd: end !== null,
    }),
    recorded: input.records.map(mainRecordLine),
    end:
      end === null
        ? null
        : { disposition: end.disposition, rationale: end.rationale },
  };
};

/** Whether a stage plans the round: the main agent's, or its fallback's. */
export const plansTheRound = (kind: StageKind): boolean =>
  kind === "main" || kind === "fallback";
