/**
 * The model pill's words: `Claude Code · z.ai › GLM-5.3 Flash › High` (A6, A7, A9, A10).
 *
 * Plain functions over the harness catalogue, so the importer's composer chip and a settings
 * row's pill say the same three things the same way, and a test can read them without a DOM.
 *
 * **On instances** (goal port, H1–H3): the harness is the instance's display name, since two
 * Claude Code instances must not both read "cc"; the model is its display name (label, else
 * the provider's own name, never an alias); the thinking level is its choice's label ("High",
 * "Default"). Ids stay what a pill stores and a run sends.
 */
import {
  catalogueEntryOf,
  defaultPillInstance,
  triagerPillFor,
  displayedModelOption,
  fallbackFamilyProblem,
  modelDisplayName,
  modelOptionDescriptors,
  realModelOf,
  type HarnessInstanceView,
  type ModelOptionDescriptor,
  type ModelOptionSelection,
  type ModelPill,
  type PromptRole,
} from "@bit/contracts";
import { runsWithFullAccess } from "@bit/prompts";

/**
 * Whether a role's agents run with full access on an instance (goal port P8, from D5 and
 * slice 6b): every role on Pi, which has no permission gate; on Claude Code the workers, the
 * goal agent and the main agent, which run `bypassPermissions`. `@bit/prompts`' one map
 * decides; a pill or a harness row for that role carries the one "full access" mark.
 */
export const isFullAccess = (
  instance: Pick<HarnessInstanceView, "driver"> | undefined,
  role: PromptRole,
): boolean =>
  instance !== undefined && runsWithFullAccess(role, instance.driver);

/**
 * The model's thinking option: the one select descriptor a model offers today, Claude Code's
 * `effort` or Pi's `thinkingLevel`. `undefined` for a model that offers
 * none, which then shows a two-part pill.
 */
export const thinkingDescriptor = (
  descriptors: readonly ModelOptionDescriptor[],
): ModelOptionDescriptor | undefined => descriptors[0];

/**
 * The thinking segment for a chat composer: the chosen level's label, or the model's own
 * default's ("Default"). `undefined` when the model offers no thinking option.
 */
export const thinkingSegment = (
  descriptors: readonly ModelOptionDescriptor[],
  selections: readonly ModelOptionSelection[],
): string | undefined => {
  const descriptor = thinkingDescriptor(descriptors);
  if (descriptor === undefined) return undefined;
  return displayedModelOption(descriptor, selections).label;
};

/** What a settings pill resolves to on this server now: `null` parts read through defaults. */
export interface ResolvedPill {
  /** The instance the pill runs on, when this server configures it. */
  readonly instance: HarnessInstanceView | undefined;
  /**
   * The harness name to show: a configured instance's name, or the id the record names
   * followed by "(not configured)" when this server no longer configures it (D3).
   */
  readonly harness: string;
  /** The model id: the stored one, else the instance's default. */
  readonly model: string;
  /** What a screen calls {@link model}: its label, else the provider's name, else the id. */
  readonly modelName: string;
  readonly descriptors: readonly ModelOptionDescriptor[];
  /** The thinking level's id: the stored one, else the model's default; none if it offers none. */
  readonly thinking: string | undefined;
  /** The thinking segment as shown: the level's label ("High", "Default"). */
  readonly thinkingLabel: string | undefined;
  /** The pill's role runs with full access on its instance ({@link isFullAccess}). */
  readonly fullAccess: boolean;
}

/**
 * The instance a `null` harness means: **the first configured one**, ready or not (D4). A
 * pill on the server's default never moves to another provider because the first is down.
 */
export const defaultInstance = (
  instances: readonly HarnessInstanceView[],
): HarnessInstanceView | undefined => defaultPillInstance(instances);

/** Reads a stored pill of a role through this server's catalogue and defaults. */
export const resolvePill = (
  stored: ModelPill,
  instances: readonly HarnessInstanceView[],
  role: PromptRole,
): ResolvedPill => {
  // A triager's default is not "the first instance's default model" (findings loop F4):
  // a pill that names neither harness nor model reads through the fast-model rule the
  // server runs it by. The report reviewer's default is the triager's (findings loop F6b).
  const read =
    role === "triager" || role === "report_reviewer"
      ? triagerPillFor(stored, instances)
      : stored;
  const pill = read;
  const instance =
    pill.harness === null
      ? defaultInstance(instances)
      : instances.find((each) => each.instanceId === pill.harness);
  const model = pill.model ?? instance?.defaultModel ?? "";
  const descriptors = modelOptionDescriptors(
    catalogueEntryOf(instance?.models, model),
  );
  const descriptor = thinkingDescriptor(descriptors);
  const shown =
    descriptor === undefined
      ? undefined
      : displayedModelOption(
          descriptor,
          pill.thinking === null
            ? []
            : [{ id: descriptor.id, value: pill.thinking }],
        );
  return {
    instance,
    harness:
      instance?.displayName ??
      (pill.harness === null
        ? "Server default"
        : `${pill.harness} (not configured)`),
    model,
    modelName: model === "" ? "" : modelDisplayName(instance?.models, model),
    descriptors,
    thinking: shown?.value ?? pill.thinking ?? undefined,
    // A level the model does not offer says so (fun, R1-L6): its runs go without one.
    // Only when the catalogue is known: a down instance's model offers nothing yet.
    thinkingLabel:
      pill.thinking !== null &&
      instance !== undefined &&
      instance.ready &&
      instance.catalogueKnown !== false &&
      (shown === undefined || !shown.known)
        ? `${pill.thinking} (not offered by this model)`
        : (shown?.label ?? pill.thinking ?? undefined),
    fullAccess: isFullAccess(instance, role),
  };
};

/**
 * The fallback main agent a goal is offered when it is switched on (round fallback1): the
 * first ready harness's default model that is of another family than the main agent's, else
 * the first such model it has. A pill of `null`s when there is none: the check then says why.
 */
export const suggestedFallback = (
  main: ModelPill,
  instances: readonly HarnessInstanceView[],
): ModelPill => {
  const of = resolvePill(main, instances, "main");
  const mains = {
    model: of.model,
    real: realModelOf(of.instance?.models ?? [], of.model),
  };
  for (const { ready, instanceId, defaultModel, models } of instances) {
    if (!ready) continue;
    const model = [defaultModel, ...models.map((each) => each.id)].find(
      (id) =>
        fallbackFamilyProblem(mains, {
          model: id,
          real: realModelOf(models, id),
        }) === undefined,
    );
    if (model !== undefined)
      return { harness: instanceId, model, thinking: null };
  }
  return { harness: null, model: null, thinking: null };
};

/**
 * Whether two pills run the same thing on this server now (bug-forge C2 fix 1, N3): the
 * same instance, model and thinking level once each `null` part is read through its
 * default. A pill that names worker 1's defaults explicitly is the same run as worker 1's.
 */
export const samePill = (
  a: ModelPill,
  b: ModelPill,
  instances: readonly HarnessInstanceView[],
  role: PromptRole,
): boolean => {
  const left = resolvePill(a, instances, role);
  const right = resolvePill(b, instances, role);
  return (
    (left.instance?.instanceId ?? a.harness) ===
      (right.instance?.instanceId ?? b.harness) &&
    left.model === right.model &&
    left.thinking === right.thinking
  );
};

/** The pill as one line of text: `Claude Code · z.ai › GLM-5.3 Flash › High`. */
export const pillText = (resolved: ResolvedPill): string =>
  [
    resolved.harness,
    resolved.model === "" ? "No model" : resolved.modelName,
    ...(resolved.thinkingLabel === undefined ? [] : [resolved.thinkingLabel]),
  ].join(" › ") + (resolved.fullAccess ? " (full access)" : "");

/**
 * What an agent picker's menu asks for beyond a pick: Agent definitions…, which opens Target
 * settings › Agents, where the folder the agents are read from is (goal port slice F).
 */
export type DefinitionAction = { readonly kind: "settings" };
