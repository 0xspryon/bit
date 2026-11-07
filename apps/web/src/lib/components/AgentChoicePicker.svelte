<script lang="ts">
  /**
   * A settings field's harness and model (A9 H6/H7): the main agent's, the workers' default,
   * a challenger's and the goal agent's default. A6's model chip and the Harness · Model ·
   * Reasoning dialog it opens ({@link ModelSelector}), applying picks as they are made.
   *
   * **`null` is "the server's default".** A settings record outlives one harness
   * configuration, so the built-in record names neither an instance nor a model. The chip
   * then shows what the default resolves to on this server *now*, and says so in its title;
   * the first pick makes the choice explicit.
   *
   * **No reasoning options.** A settings record stores a harness and a model; a reasoning
   * level is a choice made per session, in the chat, so the dialog's third column is empty.
   */
  import type { AgentChoice, HarnessInstanceView } from "@bit/contracts";

  import ModelSelector from "./ModelSelector.svelte";

  let {
    value,
    instances,
    onchange,
    label,
    disabled = false,
    subject = "This agent",
  }: {
    value: AgentChoice;
    instances: readonly HarnessInstanceView[];
    onchange: (next: AgentChoice) => void;
    /** The chip's accessible name: "Main agent harness and model". */
    label: string;
    disabled?: boolean;
    /** What the dialog's options column says the options are of. */
    subject?: string;
  } = $props();

  let open = $state(false);
  let query = $state("");
  let trigger = $state<HTMLButtonElement | null>(null);

  let fallback = $derived(
    instances.find((instance) => instance.isDefault) ?? instances[0],
  );
  let active = $derived(
    value.harness === null
      ? fallback
      : instances.find((instance) => instance.instanceId === value.harness),
  );
  let model = $derived(value.model ?? active?.defaultModel ?? "");
  let modelView = $derived(active?.models.find((entry) => entry.id === model));
  /** The harness the chip names: a configured one, or the id a record names. */
  let harness = $derived(
    active?.displayName ?? value.harness ?? "Server default",
  );
  let title = $derived(
    [
      value.harness === null
        ? `Harness: the server's default (${active?.displayName ?? "none configured"})`
        : active === undefined
          ? `Harness: '${value.harness}', which this server does not configure`
          : `Harness: ${active.displayName}`,
      value.model === null
        ? `Model: the harness's default${model === "" ? "" : ` (${model})`}`
        : `Model: ${model}`,
    ].join(" · "),
  );
</script>

<span class={["choice", disabled && "disabled"]} {title}>
  {#if disabled}
    <!-- A record that cannot be edited (an ended goal's) shows the chip held. -->
    <span class="held">{harness} · {model === "" ? "No model" : model}</span>
  {:else}
    <ModelSelector
      {instances}
      {active}
      {model}
      {modelView}
      descriptors={[]}
      selections={[]}
      dropped={[]}
      {harness}
      bind:open
      bind:query
      bind:trigger
      onPickInstance={(instanceId) => {
        onchange({ harness: instanceId, model: null });
      }}
      onPickModel={(modelId) => {
        onchange({
          harness: value.harness ?? active?.instanceId ?? null,
          model: modelId,
        });
        open = false;
      }}
      onPickOption={() => undefined}
      chipLabel={label}
      chipTitle={title}
      dialogTitle="Harness and model"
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
  .choice {
    display: inline-flex;
    min-width: 0;
  }
  .held {
    display: inline-flex;
    align-items: center;
    height: 28px;
    padding: 0 9px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    color: var(--text-muted);
    font: 400 12px/1 var(--font-mono);
    white-space: nowrap;
  }
</style>
