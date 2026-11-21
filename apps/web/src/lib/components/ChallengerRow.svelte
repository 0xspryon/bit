<script lang="ts">
  /**
   * One challenger in a planner chain (A9 H6, A10 T1): grip, number, name, its one-line brief,
   * its agent-definition pill, its `harness › model › thinking` pill and remove.
   *
   * **The definition pill opens a menu** of the challenger definitions, each with its
   * description — the only place a description shows — and the current one checked: the
   * built-in `challenger` and this target's active custom challengers (goal-loop slice 4a; an
   * archived one is listed only while it is the current choice), then "Edit definition…" and
   * "New challenger definition…", which go to Target settings › Agents.
   *
   * **Reordering by keyboard.** The grip is a button: ArrowUp and ArrowDown move the row one
   * place, and focus stays on its grip in the new place, which a live region announces.
   * Dragging the grip does the same with a pointer.
   */
  import {
    MAX_BRIEF_CHARS,
    type AgentDefinitionView,
    type ChainAgent,
    type HarnessInstanceView,
  } from "@bit/contracts";

  import MenuButton from "./MenuButton.svelte";
  import ModelPillPicker from "./ModelPillPicker.svelte";
  import { IconAngleDown, IconClose, IconGrip, IconWarning } from "../icons";
  import type { DefinitionAction } from "../modelPill";

  let {
    agent,
    index,
    name,
    count,
    definitions,
    instances,
    editable,
    sameModelAs,
    problems = [],
    warnings = [],
    briefProblems = [],
    onchange,
    onremove,
    onmove,
    ondropfrom,
    ondefinition,
    grip = $bindable(),
  }: {
    agent: ChainAgent;
    /** Its place in the chain, from 0. */
    index: number;
    /** "Challenger 1". */
    name: string;
    /** How many challengers the chain has, for the grip's bounds. */
    count: number;
    definitions: readonly AgentDefinitionView[];
    instances: readonly HarnessInstanceView[];
    editable: boolean;
    /** The other agents on the same model, by name: the warning under the row. */
    sameModelAs: readonly string[];
    /** Everything wrong with this row, from the settings' one validator or the server. */
    problems?: readonly string[];
    /** What is only noted about it (a harness that is down): shown, never blocking. */
    warnings?: readonly string[];
    /** The ones about its brief, which mark the brief field itself. */
    briefProblems?: readonly string[];
    onchange: (next: ChainAgent) => void;
    onremove: () => void;
    /** Moves this row by `by` places (−1 up, +1 down). */
    onmove: (by: number) => void;
    /** Another row's grip was dropped on this one: move it here. */
    ondropfrom: (from: number) => void;
    grip?: HTMLButtonElement | null | undefined;
    /**
     * Edit definition… and New challenger definition… from a challenger's definition menu
     * (A9 H6, A10 T1). Absent: the menu offers neither.
     */
    ondefinition?: ((action: DefinitionAction) => void) | undefined;
  } = $props();

  let challengers = $derived(
    definitions.filter(
      (entry) =>
        entry.role === "challenger" &&
        (!entry.archived || entry.id === agent.definitionId),
    ),
  );
  const EDIT = "\u0000edit";
  const NEW = "\u0000new";
  let definition = $derived(
    challengers.find((entry) => entry.id === agent.definitionId),
  );
  const problemsId = $props.id();
</script>

<li
  class="row"
  aria-label={name}
  ondragover={(event) => {
    if (editable) event.preventDefault();
  }}
  ondrop={(event) => {
    const from = Number(
      event.dataTransfer?.getData("text/x-bit-chain-index") ?? "",
    );
    if (!Number.isInteger(from) || from === index) return;
    event.preventDefault();
    ondropfrom(from);
  }}
>
  <div class="lead">
    <button
      bind:this={grip}
      type="button"
      class="grip"
      draggable={editable}
      disabled={!editable}
      aria-label="Reorder {name}: use the up and down arrow keys"
      title="Drag to reorder, or focus and use the arrow keys"
      onkeydown={(event) => {
        if (event.key === "ArrowUp" && index > 0) {
          event.preventDefault();
          onmove(-1);
        } else if (event.key === "ArrowDown" && index < count - 1) {
          event.preventDefault();
          onmove(1);
        }
      }}
      ondragstart={(event) => {
        event.dataTransfer?.setData("text/x-bit-chain-index", String(index));
        if (event.dataTransfer !== null)
          event.dataTransfer.effectAllowed = "move";
      }}
    >
      <IconGrip width="12" height="12" />
    </button>
    <span class="number">{index + 1}</span>
  </div>

  <div class="body">
    <div class="line">
      <span class="name">{name}</span>
      <input
        class="brief"
        type="text"
        value={agent.brief}
        maxlength={MAX_BRIEF_CHARS}
        disabled={!editable}
        aria-label="One-line brief for {name}"
        aria-invalid={briefProblems.length > 0}
        aria-describedby={problems.length > 0 ? problemsId : undefined}
        placeholder="What should this challenger look for that the main agent might miss?"
        oninput={(event) =>
          onchange({
            ...agent,
            brief: event.currentTarget.value.replace(/[\r\n]+/g, " "),
          })}
      />
    </div>
    <div class="pills">
      <MenuButton
        label="Agent definition for {name}: {agent.definitionId}"
        title={definition === undefined
          ? `'${agent.definitionId}' is not a challenger definition this server has. Pick another.`
          : definition.description}
        triggerClass={[
          "pill",
          "definition",
          definition === undefined && "missing",
        ]
          .filter(Boolean)
          .join(" ")}
        disabled={!editable}
        width={320}
        items={[
          ...challengers.map((entry) => ({
            id: entry.id,
            label: entry.id,
            hint: `${entry.description}${entry.builtIn ? " · built-in" : entry.archived ? " · archived" : " · custom"}`,
            current: entry.id === agent.definitionId,
          })),
          ...(ondefinition === undefined
            ? []
            : [
                {
                  id: EDIT,
                  label: "Edit definition…",
                  hint: "Target settings › Agents",
                },
                { id: NEW, label: "New challenger definition…" },
              ]),
        ]}
        onpick={(id) => {
          if (id === EDIT)
            ondefinition?.({ kind: "edit", id: agent.definitionId });
          else if (id === NEW) ondefinition?.({ kind: "new" });
          else onchange({ ...agent, definitionId: id });
        }}
      >
        {#snippet trigger()}
          {#if definition === undefined}
            <IconWarning width="11" height="11" />
          {/if}
          <span>{agent.definitionId}</span>
          <IconAngleDown width="11" height="11" />
        {/snippet}
      </MenuButton>
      <ModelPillPicker
        value={agent.pill}
        {instances}
        disabled={!editable}
        warning={sameModelAs.length > 0}
        role="challenger"
        label="{name} harness, model and thinking"
        subject={name}
        onchange={(next) => onchange({ ...agent, pill: next })}
      />
    </div>
    {#if problems.length > 0}
      <div id={problemsId}>
        {#each problems as message (message)}
          <p class="problem" role="alert">{message}</p>
        {/each}
      </div>
    {/if}
    {#each warnings as message (message)}
      <p class="warning" role="status">
        <IconWarning width="12" height="12" />
        {message}
      </p>
    {/each}
    {#if definition === undefined && problems.length === 0}
      <p class="flag" role="note">
        <IconWarning width="12" height="12" />
        No challenger definition '{agent.definitionId}' on this server. It was
        renamed or removed; pick another.
      </p>
    {/if}
    {#if sameModelAs.length > 0}
      <p class="warning">
        <IconWarning width="12" height="12" />
        Same model as {sameModelAs.join(" and ")} — a second look from the same model
        adds little.
      </p>
    {/if}
  </div>

  <button
    type="button"
    class="remove"
    aria-label="Remove {name}"
    title="Remove {name}"
    disabled={!editable}
    onclick={onremove}
  >
    <IconClose width="12" height="12" />
  </button>
</li>

<style>
  .row {
    display: grid;
    grid-template-columns: 48px minmax(0, 1fr) 28px;
    gap: 10px;
    align-items: start;
    padding: 10px 12px 10px 12px;
    border-bottom: 1px solid var(--border-muted);
  }
  .lead {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
  }
  .grip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-faint);
    cursor: grab;
  }
  .grip:hover:not(:disabled) {
    background: var(--overlay-hover);
    color: var(--icon-muted);
  }
  .grip:disabled {
    cursor: default;
  }
  .number {
    color: var(--text-faint);
    font: 400 12px/1 var(--font-mono);
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .name {
    flex: none;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .brief {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01, transparent);
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
  }
  .brief:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .brief[aria-invalid="true"] {
    border-color: var(--state-border-danger, var(--state-fg-danger));
  }
  .problem {
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
  .brief:disabled {
    color: var(--text-muted);
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .pills :global(.pill) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 9px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 400 12px/1 var(--font-mono);
    white-space: nowrap;
    cursor: pointer;
  }
  .pills :global(.pill:hover:not(:disabled)) {
    background: var(--overlay-hover);
  }
  .pills :global(.pill.missing) {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .flag,
  .warning {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  .remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    margin-top: 2px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .remove:hover:not(:disabled) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .remove:disabled {
    color: var(--icon-faint);
    cursor: default;
  }
</style>
