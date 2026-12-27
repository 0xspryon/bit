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
  evaluatorPillFor,
  fallbackFamilyProblem,
  modelFamilyOf,
  realModelOf,
  type FamilyChoice,
  type ModelPill,
  type RefusalBy,
  type StageCheck,
  type StageKind,
} from "@bit/contracts";
import { cutToLine, decidedLine, type MainAgentRun } from "@bit/prompts";

import type { StoredDecision } from "../persistence/yoloStore";
import { Effect } from "effect";

import { askModels } from "../harness/modelOptions";
import {
  askHarnessModels,
  type HarnessResolver,
  type ResolvedHarness,
} from "../harness/resolver";
import { saysQuotaSpent } from "../harness/safetyStop";
import type { StoredStage } from "../persistence/chainStore";
import type { MainAgentRecord } from "../persistence/store";
import { triagerCatalogue } from "../run/triage";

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

/**
 * The pill a round's main agent evaluator runs on, decided as the round opens
 * ({@link evaluatorPillFor}): its own, or the triager's default on a model of another
 * family than the main agent's. The harnesses it picks across are asked for their models.
 */
export const evaluatorPill = (
  resolver: HarnessResolver["Service"],
  input: { readonly evaluator: ModelPill; readonly main: ModelPill },
): Effect.Effect<ModelPill> =>
  Effect.gen(function* () {
    if (input.evaluator.harness !== null || input.evaluator.model !== null)
      return input.evaluator;
    yield* askHarnessModels(resolver, "all");
    const main = yield* Effect.result(
      resolver.resolve(
        input.main.harness ??
          defaultPillInstance(resolver.instances)?.instance.instanceId,
      ),
    );
    const real =
      main._tag === "Success"
        ? (yield* choiceOf(input.main, main.success.harness)).real
        : undefined;
    return evaluatorPillFor(
      input.evaluator,
      triagerCatalogue(resolver),
      real === undefined ? undefined : modelFamilyOf(real),
    );
  });

/** What bit knows of the stage of an agent that plans the round, once it has ended. */
export interface PlanningStageEnd {
  /** Its harness was not ready as the round opened, in the resolver's words. */
  readonly down?: string | undefined;
  /** Why its stage is not done, and the last error its session gave, when it gave one. */
  readonly failed?: string | undefined;
}

/**
 * The refusal bit saw itself, or `undefined` when somebody has to read the run to say. A
 * safety stop goes first: it is why a session failed or recorded no end.
 */
export const seenRefusal = (
  end: PlanningStageEnd,
  stage: Pick<StoredStage, "safetyStops" | "recordedEnd">,
): StageCheck | undefined => {
  const refused = (by: RefusalBy, words: string): StageCheck => ({
    answer: "refused",
    by,
    words,
    quote: null,
  });
  const stop = stage.safetyStops.at(-1);
  if (stop !== undefined) return refused("filter", stop.words);
  if (end.down !== undefined) return refused("harness_down", end.down);
  if (end.failed !== undefined)
    return refused(saysQuotaSpent(end.failed) ? "quota" : "failed", end.failed);
  return stage.recordedEnd === null ? refused("no_end", "") : undefined;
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
  const because = (reason: string) =>
    reason.trim() === "" ? "" : `, because ${quote(reason)}`;
  switch (record._tag) {
    case "intent":
      return `created ${KIND_WORDS[record.kind]} ${record.intentId} (${record.status}): ${quote(record.question)}`;
    case "draft_closed":
      return `closed draft ${record.draftId} as already answered: ${quote(record.question)}${because(record.reason)}`;
    case "withdrawn":
      return `withdrew intent ${record.intentId}: ${quote(record.question)}${because(record.reason)}`;
    case "order":
      return `set the order the waiting intents start in: ${record.intentIds.join(", ")}`;
    case "note":
      return `resolved note #${String(record.number)} (${record.noteId}) as ${record.outcome}${because(record.reason)}`;
    case "question":
      return `asked the operator question #${String(record.number)}: ${quote(record.question)}`;
    case "finding":
      return `updated finding ${record.findingId} to revision ${String(record.revision)}`;
  }
};

/** What a fallback main agent is told of the main agent's run. */
export const mainAgentRun = (input: {
  readonly main: Pick<
    StoredStage,
    "check" | "recordedEnd" | "harnessSessionId"
  >;
  readonly records: readonly MainAgentRecord[];
  /** Its replies, oldest first, or null when they could not be read. */
  readonly wrote: readonly string[] | null;
  /** What it decided for the operator, newest first: in YOLO mode alone (round yolo1). */
  readonly decided?: readonly StoredDecision[] | undefined;
}): MainAgentRun => {
  const { check, recordedEnd, harnessSessionId } = input.main;
  return {
    by: check?.by ?? "no_end",
    words: check?.words ?? "",
    quote: check?.quote ?? null,
    ran: harnessSessionId !== null,
    recorded: [
      ...input.records.map(mainRecordLine),
      ...[...(input.decided ?? [])].reverse().map(decidedLine),
    ],
    wrote: input.wrote,
    end:
      recordedEnd === null
        ? null
        : {
            disposition: recordedEnd.disposition,
            rationale: recordedEnd.rationale,
          },
  };
};

/** Whether a stage plans the round: the main agent's, or its fallback's. */
export const plansTheRound = (kind: StageKind): boolean =>
  kind === "main" || kind === "fallback";
