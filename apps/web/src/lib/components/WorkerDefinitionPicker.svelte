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
  import {
    AGENT_ROWS,
    AGENT_SEARCH,
    AGENTS_SETTINGS_ID,
    agentsSettingsItem,
    definitionItems,
  } from "../agentMenu";
  import { IconAngleDown, IconWarning } from "../icons";
  import type { DefinitionAction } from "../modelPill";

  let {
    value,
    definitions,
    label,
    role = "worker",
    disabled = false,
    ondefinition,
    onchange,
  }: {
    /** The worker's name chosen now. */
    value: string;
    definitions: readonly AgentDefinitionView[];
    /** The trigger's accessible name, before the current id. */
    label: string;
    /**
     * The role it picks for (bug-forge D): a worker, or the planner chain's main agent — so
     * the operator can pick another main agent before deleting one (A10 T7b) — or the
     * triager that checks a worker's positives (findings loop F4, A15), or the butler that
     * runs before a round's chain (surface tree ST3b-1), or the reviewer that checks a
     * worker's report (findings loop F6b), or the evaluators that read a main agent's run
     * (round fallback1) and a worker's (round workerfb1).
     */
    role?:
      | "worker"
      | "main"
      | "triager"
      | "butler"
      | "report_reviewer"
      | "main_evaluator"
      | "worker_evaluator";
    disabled?: boolean;
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
    onchange: (definitionId: string) => void;
  } = $props();

  let workers = $derived(definitions.filter((entry) => entry.role === role));
  let current = $derived(workers.find((entry) => entry.id === value));
  const SETTINGS = AGENTS_SETTINGS_ID;
  let roleName = $derived(
    role === "main"
      ? "main agent"
      : role === "report_reviewer"
        ? "report reviewer"
        : role === "main_evaluator"
          ? "main agent evaluator"
          : role === "worker_evaluator"
            ? "worker evaluator"
            : role,
  );
</script>

<MenuButton
  label={`${label}: ${value}`}
  title={current === undefined
    ? `'${value}' is not a ${roleName} in this target's loaded agent definitions. Pick another.`
    : current.description}
  triggerClass={["worker-definition", current === undefined && "missing"]
    .filter(Boolean)
    .join(" ")}
  {disabled}
  fixed
  width={600}
  search={AGENT_SEARCH}
  rows={AGENT_ROWS}
  items={definitionItems(workers, value)}
  pinned={ondefinition === undefined ? undefined : agentsSettingsItem()}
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
