<script lang="ts">
  /**
   * A goal's planner chain (A9 H6): challengers in order, then the main agent, always last
   * and never removed.
   *
   * Edits are the form's draft until Save. The same-model warning is worked out over the
   * whole chain, main agent included, on the model each agent resolves to on this server —
   * an agent on "the default" is on whatever the default is.
   *
   * **Challengers do not run yet**, and the editor says so in one muted line under the chain:
   * the round runner is single-agent, so a chain is stored and edited and its main agent's
   * harness and model are what a round runs on.
   */
  import {
    CHALLENGER_DEFINITION_ID,
    MAX_CHALLENGERS,
    type ChainAgent,
    type ChainAgentDefinitionView,
    type HarnessInstanceView,
  } from "@bit/contracts";
  import { tick } from "svelte";

  import AgentChoicePicker from "./AgentChoicePicker.svelte";
  import ChallengerRow from "./ChallengerRow.svelte";
  import { IconPlus, IconWarning } from "../icons";

  let {
    chain,
    definitions,
    instances,
    editable,
    onchange,
  }: {
    chain: readonly ChainAgent[];
    definitions: readonly ChainAgentDefinitionView[];
    instances: readonly HarnessInstanceView[];
    editable: boolean;
    onchange: (next: readonly ChainAgent[]) => void;
  } = $props();

  let challengers = $derived(chain.slice(0, -1));
  let main = $derived(chain.at(-1));
  let grips = $state<(HTMLButtonElement | null)[]>([]);
  let announcement = $state("");

  /** "Challenger 2": the definition's label and the row's count among its own kind. */
  let names = $derived(
    chain.map((agent, index) => {
      if (index === chain.length - 1) return "the main agent";
      const label =
        definitions.find((entry) => entry.id === agent.agentDefinitionId)
          ?.label ?? agent.agentDefinitionId;
      const nth = chain
        .slice(0, index + 1)
        .filter(
          (other) => other.agentDefinitionId === agent.agentDefinitionId,
        ).length;
      return `${label} ${String(nth)}`;
    }),
  );

  /** The model an agent runs on here: its own, or its harness's default. */
  const resolvedModel = (agent: ChainAgent): string => {
    const instance =
      agent.harness === null
        ? (instances.find((each) => each.isDefault) ?? instances[0])
        : instances.find((each) => each.instanceId === agent.harness);
    return agent.model ?? instance?.defaultModel ?? "";
  };

  /** For each agent, the names of the others on its model. */
  let sameModel = $derived(
    chain.map((agent, index) => {
      const model = resolvedModel(agent);
      if (model === "") return [];
      return chain
        .map((other, at) => ({ other, at }))
        .filter(
          ({ other, at }) => at !== index && resolvedModel(other) === model,
        )
        .map(({ at }) =>
          at === chain.length - 1 ? "the main agent" : (names[at] ?? ""),
        );
    }),
  );

  const capitalised = (text: string) =>
    text.charAt(0).toUpperCase() + text.slice(1);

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
    const main = chain.at(-1);
    if (main === undefined) return;
    onchange([
      ...challengers,
      {
        agentDefinitionId: CHALLENGER_DEFINITION_ID,
        harness: null,
        model: null,
        instruction: "",
      },
      main,
    ]);
    await tick();
    document
      .getElementById(`challenger-${String(challengers.length - 1)}-message`)
      ?.focus();
  }

  function remove(index: number): void {
    onchange(chain.filter((_, at) => at !== index));
    announcement = `Removed ${names[index] ?? "the challenger"}.`;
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
            name={capitalised(names[index] ?? "")}
            count={challengers.length}
            {definitions}
            {instances}
            {editable}
            sameModelAs={sameModel[index] ?? []}
            bind:grip={grips[index]}
            onchange={(next) => replace(index, next)}
            onremove={() => remove(index)}
            onmove={(by) => void move(index, by)}
            ondropfrom={(from) => void move(from, index - from)}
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
        <span class="main-choice">
          <AgentChoicePicker
            value={{ harness: main.harness, model: main.model }}
            {instances}
            disabled={!editable}
            label="Main agent harness and model"
            subject="The main agent"
            onchange={(next) =>
              replace(chain.length - 1, {
                ...main,
                harness: next.harness,
                model: next.model,
              })}
          />
        </span>
        <span class="last">Always last</span>
        {#if (sameModel.at(-1) ?? []).length > 0}
          <p class="warning">
            <IconWarning width="12" height="12" />
            Same model as {(sameModel.at(-1) ?? [])
              .map(capitalised)
              .join(" and ")} — a second look from the same model adds little.
          </p>
        {/if}
      </div>
    {/if}
  </div>
  <p class="later">
    Challengers run from a later release: a round runs the main agent alone
    today.
  </p>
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
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .add-row {
    padding: 6px 12px 6px 40px;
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
    grid-template-columns: 16px 140px minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px 12px;
    padding: 12px 12px 12px 46px;
  }
  .number {
    color: var(--text-faint);
    font: 400 12px/1 var(--font-mono);
  }
  .name {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .main-choice {
    display: flex;
    min-width: 0;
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
  .later {
    margin: 8px 0 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
</style>
