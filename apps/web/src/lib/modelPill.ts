/**
 * The model pill's words: `oc › openai/gpt-5.6-sol › high` (A6, A7, A9, A10).
 *
 * Plain functions over the harness catalogue, so the importer's composer chip and a settings
 * row's pill say the same three things the same way, and a test can read them without a DOM.
 */
import {
  displayedModelOption,
  modelOptionDescriptors,
  type HarnessInstanceView,
  type ModelOptionDescriptor,
  type ModelOptionSelection,
  type ModelPill,
} from "@bit/contracts";

/** The short codes the designs use for the two harnesses bit drives. */
const SHORT_NAMES: Readonly<Record<string, string>> = {
  "claude-code": "cc",
  opencode: "oc",
};

/**
 * A harness's short code: `cc`, `oc`, or the first two letters of its name for a driver the
 * designs have no code for.
 */
export const harnessShortName = (
  driver: string | undefined,
  displayName: string,
): string => {
  const known = driver === undefined ? undefined : SHORT_NAMES[driver];
  if (known !== undefined) return known;
  const lower = displayName.toLowerCase();
  if (lower.includes("claude")) return "cc";
  if (lower.includes("opencode")) return "oc";
  return lower.replace(/[^a-z0-9]/g, "").slice(0, 2) || "?";
};

/**
 * The model's thinking option: the one select descriptor a model offers today, Claude Code's
 * `effort` or OpenCode's `variant`. `undefined` for a model that offers none, which then
 * shows a two-part pill.
 */
export const thinkingDescriptor = (
  descriptors: readonly ModelOptionDescriptor[],
): ModelOptionDescriptor | undefined => descriptors[0];

/**
 * The thinking segment for a chat composer: the level set on the model, or the model's own
 * default, as the harness's id (`high`, `max`, `default`). `undefined` when the model offers
 * no thinking option.
 */
export const thinkingSegment = (
  descriptors: readonly ModelOptionDescriptor[],
  selections: readonly ModelOptionSelection[],
): string | undefined => {
  const descriptor = thinkingDescriptor(descriptors);
  if (descriptor === undefined) return undefined;
  const shown = displayedModelOption(descriptor, selections);
  return shown.value ?? "default";
};

/** What a settings pill resolves to on this server now: `null` parts read through defaults. */
export interface ResolvedPill {
  /** The instance the pill runs on, when this server configures it. */
  readonly instance: HarnessInstanceView | undefined;
  /** The harness name to show: a configured one, or the id the record names. */
  readonly harness: string;
  readonly model: string;
  readonly descriptors: readonly ModelOptionDescriptor[];
  /** The thinking segment: the stored level, else the model's default, else nothing. */
  readonly thinking: string | undefined;
}

/** The instance a `null` harness means: the server's default, else the first configured. */
export const defaultInstance = (
  instances: readonly HarnessInstanceView[],
): HarnessInstanceView | undefined =>
  instances.find((instance) => instance.isDefault) ?? instances[0];

/** Reads a stored pill through this server's catalogue and defaults. */
export const resolvePill = (
  pill: ModelPill,
  instances: readonly HarnessInstanceView[],
): ResolvedPill => {
  const instance =
    pill.harness === null
      ? defaultInstance(instances)
      : instances.find((each) => each.instanceId === pill.harness);
  const model = pill.model ?? instance?.defaultModel ?? "";
  const descriptors = modelOptionDescriptors(
    instance?.models.find((entry) => entry.id === model),
  );
  const descriptor = thinkingDescriptor(descriptors);
  const thinking =
    pill.thinking ??
    (descriptor === undefined
      ? undefined
      : (descriptor.options.find((choice) => choice.isDefault === true)?.id ??
        undefined));
  return {
    instance,
    harness: instance?.displayName ?? pill.harness ?? "Server default",
    model,
    descriptors,
    thinking,
  };
};

/** The pill as one line of text: `oc › openai/gpt-5.6-sol › high`. */
export const pillText = (resolved: ResolvedPill): string =>
  [
    harnessShortName(resolved.instance?.driver, resolved.harness),
    resolved.model === "" ? "No model" : resolved.model,
    ...(resolved.thinking === undefined ? [] : [resolved.thinking]),
  ].join(" › ");

/** What a challenger's definition menu asks for beyond a pick (A10 T1). */
export type DefinitionAction =
  | { readonly kind: "edit"; readonly id: string }
  /** New agent definition…, for a challenger (the chain) or a worker (slice 5b). */
  | { readonly kind: "new"; readonly role?: "challenger" | "worker" };
