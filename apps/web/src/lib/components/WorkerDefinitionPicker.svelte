<script lang="ts">
  /**
   * The worker definition a worker runs as (goal-loop slice 5b): the agent selector beside a
   * worker's harness › model › thinking pill — the default worker in goal settings and goal
   * defaults, Suggest a worker… and Resume in another worker….
   *
   * It lists this target's worker definitions, each with its description: bit's `worker` and
   * the active `worker-…` customs. An archived one is listed only while it is the current
   * choice — it keeps running where it is already used, and is never offered anywhere new.
   * With `ondefinition`, the menu also offers Edit definition… and New worker definition…
   * (Target settings › Agents).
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
    /** The definition id chosen now. */
    value: string;
    definitions: readonly AgentDefinitionView[];
    /** The trigger's accessible name, before the current id. */
    label: string;
    disabled?: boolean;
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
    onchange: (definitionId: string) => void;
  } = $props();

  let workers = $derived(
    definitions.filter(
      (entry) =>
        entry.role === "worker" && (!entry.archived || entry.id === value),
    ),
  );
  let current = $derived(workers.find((entry) => entry.id === value));
  const EDIT = "\u0000edit";
  const NEW = "\u0000new";
</script>

<MenuButton
  label={`${label}: ${value}`}
  title={current === undefined
    ? `'${value}' is not a worker definition this target has. Pick another.`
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
      hint: `${entry.description}${entry.builtIn ? " · built-in" : entry.archived ? " · archived" : " · custom"}`,
      current: entry.id === value,
    })),
    ...(ondefinition === undefined
      ? []
      : [
          {
            id: EDIT,
            label: "Edit definition…",
            hint: "Target settings › Agents",
          },
          { id: NEW, label: "New worker definition…" },
        ]),
  ]}
  onpick={(id) => {
    if (id === EDIT) ondefinition?.({ kind: "edit", id: value });
    else if (id === NEW) ondefinition?.({ kind: "new", role: "worker" });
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
