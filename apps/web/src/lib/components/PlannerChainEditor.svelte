<script lang="ts">
  import type { DefinitionAction } from "../modelPill";
  /**
   * A goal's planner chain (A9 H6, A10 T1): challengers in order, then the main agent,
   * always last and never removed.
   *
   * Edits are the form's draft until Save. The same-model warning is worked out over the
   * whole chain, main agent included, on the model each agent resolves to on this server —
   * an agent on "the default" is on whatever the default is — and marks both rows.
   *
   * **Challengers do not run yet**, and the editor says so in one muted line under the chain:
   * the round runner is single-agent until goal-loop slice 4, so a chain is stored and edited
   * and its main agent's harness and model are what a round runs on.
   */
  import {
    MAX_CHALLENGERS,
    newChallenger,
    problemsAt,
    sameModelIndices,
    type AgentDefinitionView,
    type ChainAgent,
    type HarnessInstanceView,
    type SettingsProblem,
  } from "@bit/contracts";
  import { tick } from "svelte";

  import ChallengerRow from "./ChallengerRow.svelte";
  import ModelPillPicker from "./ModelPillPicker.svelte";
  import WorkerDefinitionPicker from "./WorkerDefinitionPicker.svelte";
  import { resolvePill } from "../modelPill";
  import { IconPlus, IconWarning } from "../icons";

  let {
    chain,
    definitions,
    instances,
    editable,
    problems = [],
    warnings = [],
    onchange,
    ondefinition,
  }: {
    chain: readonly ChainAgent[];
    /** Every problem the form marks; each row shows those under `plannerChain.<index>`. */
    problems?: readonly SettingsProblem[];
    /** Warnings that do not block a save (a harness that is down), placed the same way. */
    warnings?: readonly SettingsProblem[];
    definitions: readonly AgentDefinitionView[];
    instances: readonly HarnessInstanceView[];
    editable: boolean;
    onchange: (next: readonly ChainAgent[]) => void;
    /**
     * Agent definitions… from an agent picker's menu: Target settings › Agents
     * (A9 H6, A10 T1). Absent: the menu offers neither.
     */
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
  } = $props();

  let challengers = $derived(chain.slice(0, -1));
  let main = $derived(chain.at(-1));
  let grips = $state<(HTMLButtonElement | null)[]>([]);
  let announcement = $state("");

  /** "Challenger 2", or "Main agent" for the last. */
  const nameOf = (index: number): string =>
    index === chain.length - 1
      ? "Main agent"
      : `Challenger ${String(index + 1)}`;

  /** For each agent, the names of the others on the model it resolves to here. */
  let sameModel = $derived.by(() => {
    const shared = sameModelIndices(chain, (pill) => {
      // Only the model is compared; the role decides nothing here.
      const resolved = resolvePill(pill, instances, "main");
      // With no model resolvable here, only an identical record is "the same". A model id
      // is the same model only on the same instance: `sonnet` on a z.ai instance is not
      // the Anthropic one (goal port, H1).
      return resolved.model === ""
        ? `unresolved:${JSON.stringify(pill)}`
        : `${resolved.instance?.instanceId ?? pill.harness ?? ""}/${resolved.model}`;
    });
    return chain.map((_, index) => (shared.get(index) ?? []).map(nameOf));
  });

  function replace(index: number, next: ChainAgent): void {
    onchange(chain.map((agent, at) => (at === index ? next : agent)));
  }

  async function move(index: number, by: number): Promise<void> {
    const to = index + by;
    if (to < 0 || to >= challengers.length) return;
    const next = [...chain];
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(to, 0, moved);
    onchange(next);
    await tick();
    grips[to]?.focus();
    announcement = `Moved to position ${String(to + 1)} of ${String(challengers.length)}.`;
  }

  async function add(): Promise<void> {
    const last = chain.at(-1);
    if (last === undefined) return;
    onchange([...challengers, newChallenger(), last]);
    await tick();
    document
      .querySelector<HTMLInputElement>(
        `input[aria-label="One-line brief for Challenger ${String(challengers.length)}"]`,
      )
      ?.focus();
  }

  function remove(index: number): void {
    onchange(chain.filter((_, at) => at !== index));
    announcement = `Removed ${nameOf(index)}.`;
  }
</script>

<!-- Positioned, so the off-screen live region below is laid out inside the scroller, not
     at the document's foot where it would stretch the page. -->
<div class="editor">
  <div class="chain">
    {#if challengers.length > 0}
      <ol class="rows" aria-label="Challengers">
        {#each challengers as agent, index (index)}
          <ChallengerRow
            {agent}
            {index}
            name={nameOf(index)}
            count={challengers.length}
            {definitions}
            {instances}
            {editable}
            sameModelAs={sameModel[index] ?? []}
            problems={problemsAt(problems, `plannerChain.${String(index)}`)}
            warnings={problemsAt(warnings, `plannerChain.${String(index)}`)}
            briefProblems={problemsAt(
              problems,
              `plannerChain.${String(index)}.brief`,
            )}
            bind:grip={grips[index]}
            onchange={(next) => replace(index, next)}
            onremove={() => remove(index)}
            onmove={(by) => void move(index, by)}
            ondropfrom={(from) => void move(from, index - from)}
            {ondefinition}
          />
        {/each}
      </ol>
    {/if}

    <div class="add-row">
      <button
        type="button"
        class="add"
        disabled={!editable || challengers.length >= MAX_CHALLENGERS}
        title={challengers.length >= MAX_CHALLENGERS
          ? `A chain holds at most ${String(MAX_CHALLENGERS)} challengers.`
          : "Add a challenger before the main agent"}
        onclick={() => void add()}
      >
        <IconPlus width="12" height="12" />
        Add challenger
      </button>
    </div>

    {#if main !== undefined}
      <div class="main-row">
        <span class="number">{chain.length}</span>
        <span class="name">Main agent</span>
        <span class="main-pills">
          <WorkerDefinitionPicker
            value={main.definitionId}
            {definitions}
            role="main"
            label="Main agent definition"
            disabled={!editable}
            {ondefinition}
            onchange={(definitionId) =>
              replace(chain.length - 1, { ...main, definitionId })}
          />
          <ModelPillPicker
            value={main.pill}
            {instances}
            disabled={!editable}
            warning={(sameModel.at(-1) ?? []).length > 0}
            role="main"
            label="Main agent harness, model and thinking"
            subject="The main agent"
            onchange={(next) =>
              replace(chain.length - 1, { ...main, pill: next })}
          />
        </span>
        <span class="last">Always last</span>
        {#each problemsAt(problems, `plannerChain.${String(chain.length - 1)}`) as message (message)}
          <p class="problem" role="alert">{message}</p>
        {/each}
        {#each problemsAt(warnings, `plannerChain.${String(chain.length - 1)}`) as message (message)}
          <p class="warning" role="status">{message}</p>
        {/each}
        {#if (sameModel.at(-1) ?? []).length > 0}
          <p class="warning">
            <IconWarning width="12" height="12" />
            Same model as {(sameModel.at(-1) ?? []).join(" and ")} — a second look
            from the same model adds little.
          </p>
        {/if}
      </div>
    {/if}
  </div>
  <p class="visually-hidden" role="status">{announcement}</p>
</div>

<style>
  .editor {
    position: relative;
  }
  .chain {
    border: 1px solid var(--border-base);
    border-radius: 10px;
    overflow: visible;
    /* Its rows rearrange when it is narrow (ST3c, item 18), not when the window is. */
    container: planner-chain / inline-size;
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .add-row {
    padding: 6px 12px 6px 58px;
    border-bottom: 1px solid var(--border-muted);
  }
  .add {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    padding: 0 8px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/1 var(--font-sans);
    cursor: pointer;
  }
  .add:hover:not(:disabled) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .add:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  .main-row {
    display: grid;
    grid-template-columns: 16px 110px minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px 12px;
    padding: 12px 12px 12px 40px;
  }
  .number {
    color: var(--text-faint);
    font: 400 12px/1 var(--font-mono);
  }
  .name {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .main-pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  /* Too narrow to keep the pills beside the name: they take a line of their own under it. */
  @container planner-chain (max-width: 560px) {
    .main-row {
      grid-template-columns: 16px minmax(0, 1fr) auto;
      padding-left: 12px;
    }
    .main-pills {
      grid-row: 2;
      grid-column: 2 / -1;
    }
  }
  .last {
    padding: 2px 6px;
    border: 1px solid var(--border-base);
    border-radius: 3px;
    color: var(--text-faint);
    font: 500 10px/14px var(--font-mono);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .warning {
    grid-column: 2 / -1;
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  .problem {
    grid-column: 2 / -1;
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
</style>
