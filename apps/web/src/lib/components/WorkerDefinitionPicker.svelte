<script lang="ts">
  /**
   * The worker a worker runs as (goal-loop slice 5b): the agent selector beside a worker's
   * harness › model › thinking pill — the default worker in goal settings and goal defaults,
   * Suggest a worker… and Resume in another worker….
   *
   * It lists this target's loaded workers by name, each with its description (goal port
   * slice F: the agent definition files). A name the loaded set no longer holds is shown
   * with a warning, and refused by name where it would run. With `ondefinition`, the menu
   * also offers Agent definitions… (Target settings › Agents).
   */
  import type { AgentDefinitionView } from "@bit/contracts";

  import MenuButton from "./MenuButton.svelte";
  import { IconAngleDown, IconWarning } from "../icons";
  import type { DefinitionAction } from "../modelPill";

  let {
    value,
    definitions,
    label,
    disabled = false,
    ondefinition,
    onchange,
  }: {
    /** The worker's name chosen now. */
    value: string;
    definitions: readonly AgentDefinitionView[];
    /** The trigger's accessible name, before the current id. */
    label: string;
    disabled?: boolean;
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
    onchange: (definitionId: string) => void;
  } = $props();

  let workers = $derived(
    definitions.filter((entry) => entry.role === "worker"),
  );
  let current = $derived(workers.find((entry) => entry.id === value));
  const SETTINGS = "\u0000settings";
</script>

<MenuButton
  label={`${label}: ${value}`}
  title={current === undefined
    ? `'${value}' is not a worker in this target's loaded agent definitions. Pick another.`
    : current.description}
  triggerClass={["worker-definition", current === undefined && "missing"]
    .filter(Boolean)
    .join(" ")}
  {disabled}
  fixed
  width={320}
  items={[
    ...workers.map((entry) => ({
      id: entry.id,
      label: entry.id,
      hint: entry.description,
      current: entry.id === value,
    })),
    ...(ondefinition === undefined
      ? []
      : [
          {
            id: SETTINGS,
            label: "Agent definitions…",
            hint: "Target settings › Agents",
          },
        ]),
  ]}
  onpick={(id) => {
    if (id === SETTINGS) ondefinition?.({ kind: "settings" });
    else onchange(id);
  }}
>
  {#snippet trigger()}
    {#if current === undefined}
      <IconWarning width="11" height="11" />
    {/if}
    <span>{value}</span>
    <IconAngleDown width="11" height="11" />
  {/snippet}
</MenuButton>

<style>
  :global(.worker-definition) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 9px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 400 12px/1 var(--font-mono);
    white-space: nowrap;
    cursor: pointer;
  }
  :global(.worker-definition:hover:not(:disabled)) {
    background: var(--overlay-hover);
  }
  :global(.worker-definition.missing) {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
</style>
