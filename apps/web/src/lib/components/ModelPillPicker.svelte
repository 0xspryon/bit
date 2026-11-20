<script lang="ts">
  /**
   * A settings field's pill (A9 H6, A10 T1): the goal agent's, a challenger's, the main
   * agent's and the default worker's `harness › model › thinking`. The pill and the Harness ·
   * Model · Thinking dialog it opens ({@link ModelSelector}), applying picks as they are made:
   * the settings form around it has its own Save.
   *
   * **`null` is "the server's default"**, part by part. A settings record outlives one harness
   * configuration, so the built-in record names no instance, model or thinking level. The pill
   * then shows what the default resolves to on this server *now*, and says so in its title;
   * the first pick makes that part explicit. The default harness is **the first configured
   * instance** (D4 of the goal port), named beside "the server's default".
   *
   * **Thinking** is the model's one reasoning option (`effort`, Pi's `thinkingLevel`,
   * `variant`). Picking another harness or model clears it, since its levels are the
   * model's; picking the model's `default` stores `null`.
   *
   * Everything is said by its name (instance, model label, level label), never an id or an
   * alias; a Pi pill carries the "full access" mark (D5).
   */
  import {
    MODEL_OPTION_DEFAULT_CHOICE,
    catalogueEntryOf,
    type HarnessInstanceView,
    type ModelPill,
  } from "@bit/contracts";

  import { resolvePill, thinkingDescriptor } from "../modelPill";
  import ModelChip from "./ModelChip.svelte";
  import ModelSelector from "./ModelSelector.svelte";

  let {
    value,
    instances,
    onchange,
    label,
    disabled = false,
    warning = false,
    subject = "This agent",
  }: {
    value: ModelPill;
    instances: readonly HarnessInstanceView[];
    onchange: (next: ModelPill) => void;
    /** The pill's accessible name: "Main agent: harness, model and thinking". */
    label: string;
    disabled?: boolean;
    /** Marked in warning: H6's "same model as …". */
    warning?: boolean;
    /** What the dialog's thinking column says the options are of. */
    subject?: string;
  } = $props();

  let open = $state(false);
  let query = $state("");
  let trigger = $state<HTMLButtonElement | null>(null);

  let resolved = $derived(resolvePill(value, instances));
  let modelView = $derived(
    catalogueEntryOf(resolved.instance?.models, resolved.model),
  );
  let descriptor = $derived(thinkingDescriptor(resolved.descriptors));
  /** What the thinking column marks: the stored level, as a selection of its descriptor. */
  let selections = $derived(
    descriptor === undefined || value.thinking === null
      ? []
      : [{ id: descriptor.id, value: value.thinking }],
  );
  let title = $derived(
    [
      value.harness === null
        ? `Harness: the server's default, its first configured instance (${resolved.instance?.displayName ?? "none configured"})`
        : resolved.instance === undefined
          ? `Harness: '${value.harness}', which this server does not configure`
          : `Harness: ${resolved.instance.displayName}`,
      value.model === null
        ? `Model: the harness's default${resolved.model === "" ? "" : ` (${resolved.modelName})`}`
        : `Model: ${resolved.modelName}`,
      resolved.thinkingLabel === undefined
        ? "Thinking: this model offers no level"
        : value.thinking === null
          ? `Thinking: the model's default (${resolved.thinkingLabel})`
          : `Thinking: ${resolved.thinkingLabel}`,
      ...(resolved.fullAccess
        ? [
            "Full access: this harness has no permission gate, so the agent's shell, edit and write tools always run",
          ]
        : []),
    ].join(" · "),
  );
</script>

<span class="pill-picker" {title}>
  {#if disabled}
    <!-- A record that cannot be edited (an ended goal's) shows the pill held. -->
    <ModelChip
      kind="held"
      harness={resolved.harness}
      model={resolved.model}
      modelLabel={resolved.modelName}
      thinking={resolved.thinkingLabel}
      fullAccess={resolved.fullAccess}
      {warning}
    />
  {:else}
    <ModelSelector
      {instances}
      active={resolved.instance}
      model={resolved.model}
      {modelView}
      descriptors={resolved.descriptors}
      {selections}
      dropped={[]}
      harness={resolved.harness}
      chipModel={resolved.model}
      chipModelName={resolved.model === "" ? undefined : resolved.modelName}
      chipThinking={resolved.thinkingLabel}
      chipWarning={warning}
      bind:open
      bind:query
      bind:trigger
      onPickInstance={(instanceId) => {
        onchange({ harness: instanceId, model: null, thinking: null });
      }}
      onPickModel={(modelId) => {
        onchange({
          harness: value.harness ?? resolved.instance?.instanceId ?? null,
          model: modelId,
          thinking: null,
        });
      }}
      onPickOption={(_descriptorId, choice) => {
        onchange({
          harness: value.harness ?? resolved.instance?.instanceId ?? null,
          model: value.model ?? (resolved.model === "" ? null : resolved.model),
          thinking: choice === MODEL_OPTION_DEFAULT_CHOICE ? null : choice,
        });
      }}
      chipLabel={label}
      chipTitle={title}
      dialogTitle="Harness, model and thinking"
      {subject}
    >
      {#snippet note()}
        Saved with these settings; nothing runs until a round or a worker
        starts.
      {/snippet}
    </ModelSelector>
  {/if}
</span>

<style>
  .pill-picker {
    display: inline-flex;
    min-width: 0;
  }
</style>
