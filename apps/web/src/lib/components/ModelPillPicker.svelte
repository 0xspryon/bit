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
   * alias; a pill whose role runs with full access on its instance carries the one "full
   * access" mark (D5, slice 6b: every Pi pill, and a Claude Code worker's, goal agent's or
   * main agent's).
   *
   * **`inherit`** (surface tree ST3b-1, the butler's row): a pill that names neither a harness
   * nor a model runs on another row's pill — the main agent's — and is shown as that pill,
   * said in its title. A thinking level picked alone is kept on the inherited model, as the
   * server runs it; the first harness or model picked makes the pill the row's own.
   */
  import {
    MODEL_OPTION_DEFAULT_CHOICE,
    catalogueEntryOf,
    type HarnessInstanceView,
    type ModelPill,
    type PromptRole,
  } from "@bit/contracts";
  import { fullAccessExplanation } from "@bit/prompts";

  import { resolvePill, thinkingDescriptor } from "../modelPill";
  import FullAccessMark from "./FullAccessMark.svelte";
  import ModelChip from "./ModelChip.svelte";
  import ModelSelector from "./ModelSelector.svelte";

  let {
    value,
    instances,
    role,
    onchange,
    label,
    disabled = false,
    warning = false,
    subject = "This agent",
    inherit = undefined,
    note: pickNote = "Saved with these settings; nothing runs until a round or a worker starts.",
  }: {
    value: ModelPill;
    instances: readonly HarnessInstanceView[];
    /** Whose pill it is: what decides the full-access mark on its instance. */
    role: PromptRole;
    onchange: (next: ModelPill) => void;
    /** The pill's accessible name: "Main agent: harness, model and thinking". */
    label: string;
    disabled?: boolean;
    /** Marked in warning: H6's "same model as …". */
    warning?: boolean;
    /** What the dialog's thinking column says the options are of. */
    subject?: string;
    /**
     * The pill this one runs on while it names neither a harness nor a model, already
     * resolved by the caller (`butlerPillFor`), and whose it is: "the main agent".
     */
    inherit?: { readonly pill: ModelPill; readonly from: string } | undefined;
    /**
     * The picker's one line about what a pick does (bug-forge C2 fix 1, N1): a settings
     * field's pick is saved with the form, the Run dialog's is the run's and runs at once.
     */
    note?: string;
  } = $props();

  let open = $state(false);
  let query = $state("");
  let trigger = $state<HTMLButtonElement | null>(null);

  /** The row follows another's pill: it names no harness and no model of its own. */
  let inherited = $derived(
    inherit !== undefined && value.harness === null && value.model === null,
  );
  /** What is read through the catalogue: the pill it runs on. */
  let read = $derived(
    inherited && inherit !== undefined ? inherit.pill : value,
  );
  let resolved = $derived(resolvePill(read, instances, role));
  let modelView = $derived(
    catalogueEntryOf(resolved.instance?.models, resolved.model),
  );
  let descriptor = $derived(thinkingDescriptor(resolved.descriptors));
  /** What the thinking column marks: the stored level, as a selection of its descriptor. */
  let selections = $derived(
    descriptor === undefined || read.thinking === null
      ? []
      : [{ id: descriptor.id, value: read.thinking }],
  );
  /**
   * A triager on its default (findings loop F4), or a report reviewer on its own, which is
   * the triager's (F6b): bit picks a fast model, said as such.
   */
  let triagerDefault = $derived(
    (role === "triager" || role === "report_reviewer") &&
      value.harness === null &&
      value.model === null,
  );
  let title = $derived(
    triagerDefault
      ? `bit's default for a check: the highest Haiku model this server has, else the highest GLM Flash, else the first model of the first harness — now ${resolved.harness} › ${resolved.model === "" ? "no model" : resolved.modelName}${resolved.thinkingLabel === undefined ? "" : ` › ${resolved.thinkingLabel}`}`
      : inherited && inherit !== undefined
        ? `Same as ${inherit.from}: ${resolved.harness} › ${resolved.model === "" ? "no model" : resolved.modelName}${resolved.thinkingLabel === undefined ? "" : ` › ${resolved.thinkingLabel}`}${value.thinking === null ? "" : " (its own thinking level)"}. Pick a harness or a model to give it its own.${resolved.fullAccess ? ` · Full access: ${fullAccessExplanation(resolved.instance?.driver, role)}` : ""}`
        : [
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
                  `Full access: ${fullAccessExplanation(resolved.instance?.driver, role)}`,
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
      accessMark="outside"
      {warning}
    />
  {:else}
    <ModelSelector
      {instances}
      active={resolved.instance}
      {role}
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
      chipAccessMark="outside"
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
        const thinking = choice === MODEL_OPTION_DEFAULT_CHOICE ? null : choice;
        // A level alone keeps following the inherited pill's harness and model.
        if (inherited) onchange({ harness: null, model: null, thinking });
        else
          onchange({
            harness: value.harness ?? resolved.instance?.instanceId ?? null,
            model:
              value.model ?? (resolved.model === "" ? null : resolved.model),
            thinking,
          });
      }}
      chipLabel={label}
      chipTitle={title}
      dialogTitle="Harness, model and thinking"
      {subject}
    >
      {#snippet note()}
        {pickNote}
      {/snippet}
    </ModelSelector>
  {/if}
  {#if resolved.fullAccess}
    <!--
      Beside the chip rather than in it (P1 review, M1): in a settings column at 1024 the
      mark in the chip left the model's name a few pixels. It wraps under the chip when the
      row is narrower than both.
    -->
    <FullAccessMark explain driver={resolved.instance?.driver} {role} />
  {/if}
</span>

<style>
  .pill-picker {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    min-width: 0;
  }
</style>
