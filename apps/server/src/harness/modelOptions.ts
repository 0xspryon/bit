/**
 * What a session on one harness's model is actually handed as `createSession`'s `options`.
 *
 * The server's half of `@bit/contracts`'s `modelOption.ts`, and the one place it is applied:
 * a run (`run/supervisor.ts`) and an importer session (`import/scopeImporter.ts`) both open
 * a session on a model an operator may have set options on, and `createSession`'s contract
 * is that what it is handed is already resolved against that model's descriptors. Two
 * callers resolving separately is how one of them would start forwarding a value the other
 * drops.
 */
import {
  droppedModelOptionIds,
  explicitModelOptionSelections,
  listedModelOf,
  MODEL_OPTION_DEFAULT_CHOICE,
  modelOptionDescriptors,
  realModelOf,
  type FamilyChoice,
  type ModelOptionSelection,
  type ModelPill,
} from "@bit/contracts";
import { Effect } from "effect";

import type { AgentHarness } from "./agentHarness";

/**
 * Resolves what the operator asked for against what `model` offers on `harness`.
 *
 * Against *this* model's descriptors, from the catalogue this process observed. A model the
 * catalogue does not list offers nothing as far as we can tell, so every selection for it is
 * dropped — which is the honest answer rather than forwarding a value to a harness that never
 * said it would take one. A drop is logged, never refused: a browser holding a stale
 * catalogue is the expected case, not a client error.
 *
 * `undefined` when nothing survives, and a caller passes it on as *absent* rather than `[]`:
 * a harness told nothing applies its own default, and one told the default explicitly has
 * been pinned to today's answer.
 */
export const resolveSessionModelOptions = (
  harness: AgentHarness["Service"],
  model: string,
  requested: readonly ModelOptionSelection[] | undefined,
  what: string,
): Effect.Effect<readonly ModelOptionSelection[] | undefined> =>
  Effect.gen(function* () {
    // Against what the harness says now (fup, item 1), not a list kept from the start.
    yield* askModels(harness);
    const { options, dropped, fellBack } = modelOptionsFor(
      harness,
      model,
      requested,
    );
    if (dropped.length > 0) {
      yield* Effect.logWarning(
        `${what} named model options this model does not offer; they were dropped rather than forwarded`,
        { model, dropped: dropped.join(", ") },
      );
    }
    // A stored level the model no longer offers (fun fix 1, L5): what runs, and what the
    // attempt records, is the model's default, and the log says so rather than nothing.
    if (fellBack.length > 0) {
      yield* Effect.logWarning(
        `${what} named a value its model does not offer; it runs at the model's default`,
        { model, fellBack: fellBack.join(", ") },
      );
    }
    return options;
  });

/**
 * {@link resolveSessionModelOptions} without the log, answering what was dropped as well.
 *
 * For a caller that tells the operator rather than the log: a model switch answers
 * `droppedModelOptionIds` so the picker can say what the new model does not offer
 * (`harness/modelSwitch.ts`). The same resolution, so a switch and an open cannot disagree
 * about what a selection becomes.
 */
export const modelOptionsFor = (
  harness: AgentHarness["Service"],
  model: string,
  requested: readonly ModelOptionSelection[] | undefined,
): {
  readonly options: readonly ModelOptionSelection[] | undefined;
  readonly dropped: readonly string[];
  /**
   * Selections whose option the model has but whose value it does not offer, as
   * `id:value`: resolved to the option's default, which is what runs (fun fix 1, L5).
   */
  readonly fellBack: readonly string[];
} => {
  const selections = requested ?? [];
  // Nothing to resolve against (fup, item 1): the harness could not be asked, so a stored
  // choice runs as stored and the harness decides. Nothing is dropped and nothing falls back.
  if (harness.instance.catalogueRead === false) {
    const kept = selections.flatMap((selection) => {
      const value = selection.value.trim();
      return value === "" || value === MODEL_OPTION_DEFAULT_CHOICE
        ? []
        : [{ id: selection.id, value }];
    });
    return {
      options: kept.length === 0 ? undefined : kept,
      dropped: [],
      fellBack: [],
    };
  }
  const descriptors = modelOptionDescriptors(
    listedModelOf(harness.instance.models, model),
  );
  const options = explicitModelOptionSelections(descriptors, selections);
  const fellBack = selections.flatMap((selection) => {
    const raw = selection.value.trim();
    if (raw === "") return [];
    const resolved = options?.find((option) => option.id === selection.id);
    return resolved === undefined || resolved.value === raw
      ? []
      : [`${selection.id}:${raw}`];
  });
  return {
    options,
    dropped: droppedModelOptionIds(descriptors, selections),
    fellBack,
  };
};

/**
 * The thinking level a model pill names (`harness › model › thinking`), as the model's first
 * option descriptor — Claude Code's `effort`, Pi's `thinkingLevel` — or nothing when the pill
 * names none. A level the model does not offer is named in `dropped` as `thinking:<level>`,
 * for the caller to log (goal-loop slice 4a): the model takes no level at all, or the level
 * fell back to the model's default (fun fix 1, L5), which is then what the options carry.
 */
export const thinkingOptions = (
  harness: AgentHarness["Service"],
  model: string,
  thinking: string | null,
): {
  readonly options: readonly ModelOptionSelection[] | undefined;
  readonly dropped: readonly string[];
} => {
  if (thinking === null) return { options: undefined, dropped: [] };
  // Unread (fup, item 1): sent as stored, under the harness's own option id.
  const unread = harness.instance.thinkingOption;
  if (harness.instance.catalogueRead === false && unread !== undefined) {
    const { options } = modelOptionsFor(harness, model, [
      { id: unread, value: thinking },
    ]);
    return { options, dropped: [] };
  }
  const descriptor = modelOptionDescriptors(
    listedModelOf(harness.instance.models, model),
  )[0];
  if (descriptor === undefined)
    return { options: undefined, dropped: [`thinking:${thinking}`] };
  const { options, fellBack } = modelOptionsFor(harness, model, [
    { id: descriptor.id, value: thinking },
  ]);
  return {
    options,
    dropped: fellBack.length === 0 ? [] : [`thinking:${thinking}`],
  };
};

/**
 * {@link thinkingOptions} for a session about to start, with a level it could not take
 * logged (fun fix 1, L5): a pill's level the model does not offer used to fall back to the
 * default without a word.
 */
export const resolveThinkingOptions = (
  harness: AgentHarness["Service"],
  model: string,
  thinking: string | null,
  what: string,
): Effect.Effect<readonly ModelOptionSelection[] | undefined> =>
  Effect.gen(function* () {
    yield* askModels(harness);
    const { options, dropped } = thinkingOptions(harness, model, thinking);
    if (dropped.length > 0) {
      yield* Effect.logWarning(
        `${what}'s thinking level is not one its model offers; it runs at the model's default`,
        { model, dropped: dropped.join(", ") },
      );
    }
    return options;
  });

/**
 * Asks `harness` for its models now (fup, item 1; `HarnessInstance.refreshModels`), so the
 * descriptors a session's options resolve against are the harness's answer of the last few
 * seconds. Never fails; a harness without the ask keeps its startup list.
 */
export const askModels = (
  harness: AgentHarness["Service"],
): Effect.Effect<void> => harness.instance.refreshModels ?? Effect.void;

/** What a pill runs, as its harness says now: the family checks compare it. */
export const choiceOf = (
  pill: ModelPill,
  harness: AgentHarness["Service"],
): Effect.Effect<FamilyChoice> =>
  Effect.map(askModels(harness), () => {
    const model = pill.model ?? harness.instance.defaultModel;
    return { model, real: realModelOf(harness.instance.models, model) };
  });
