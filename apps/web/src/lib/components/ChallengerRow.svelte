<script lang="ts">
  /**
   * One challenger in a planner chain (A9 H6): grip, number, name, the prompt box, remove.
   *
   * **The prompt box is the A6 importer's composer** ({@link ChatComposer}) used as a field:
   * the box's text is the challenger's instruction, and its strip carries two pills — the
   * agent definition (its icon is the harness, named in the tooltip) and the model. No `+`
   * and no send: the words are a setting the form saves.
   *
   * **Reordering by keyboard.** The grip is a button: ArrowUp and ArrowDown move the row one
   * place, and focus stays on its grip in the new place, which a live region announces.
   * Dragging the grip does the same with a pointer.
   */
  import type {
    ChainAgent,
    ChainAgentDefinitionView,
    HarnessInstanceView,
  } from "@bit/contracts";

  import AgentChoicePicker from "./AgentChoicePicker.svelte";
  import ChatComposer from "./ChatComposer.svelte";
  import MenuButton from "./MenuButton.svelte";
  import { IconAngleDown, IconClose, IconGrip, IconWarning } from "../icons";
  import type { ChatWords, OpenChatComposer } from "../chatShell";

  let {
    agent,
    index,
    name,
    count,
    definitions,
    instances,
    editable,
    sameModelAs,
    onchange,
    onremove,
    onmove,
    ondropfrom,
    grip = $bindable(null),
  }: {
    agent: ChainAgent;
    /** Its place in the chain, from 0. */
    index: number;
    /** "Challenger 1". */
    name: string;
    /** How many challengers the chain has, for the grip's bounds. */
    count: number;
    definitions: readonly ChainAgentDefinitionView[];
    instances: readonly HarnessInstanceView[];
    editable: boolean;
    /** The other agents on the same model, by name: the warning under the box. */
    sameModelAs: readonly string[];
    onchange: (next: ChainAgent) => void;
    onremove: () => void;
    /** Moves this row by `by` places (−1 up, +1 down). */
    onmove: (by: number) => void;
    /** Another row's grip was dropped on this one: move it here. */
    ondropfrom: (from: number) => void;
    grip?: HTMLButtonElement | null | undefined;
  } = $props();

  let definition = $derived(
    definitions.find((entry) => entry.id === agent.agentDefinitionId),
  );
  let instance = $derived(
    agent.harness === null
      ? (instances.find((each) => each.isDefault) ?? instances[0])
      : instances.find((each) => each.instanceId === agent.harness),
  );
  let harnessName = $derived(
    instance?.displayName ?? agent.harness ?? "the server's default harness",
  );
  let letter = $derived(
    (instance?.displayName ?? agent.harness ?? "?").slice(0, 2).toLowerCase(),
  );

  const words: ChatWords = {
    working: "",
    copyReply: "",
    stopTurn: "",
    stopBackground: "",
    messageLabel: "",
    sendLabel: "",
    sendTitle: "",
    sendQueuedTitle: "",
    countTitle: "",
    questionsAsked: () => "",
  };

  /** The box as a field: its draft is the instruction, and it never sends. */
  let composer: OpenChatComposer = $derived({
    get draft() {
      return agent.instruction;
    },
    set draft(text: string) {
      onchange({ ...agent, instruction: text });
    },
    sending: false,
    blocked: !editable,
    placeholder:
      "What should this challenger look for that the main agent might miss?",
    send: () => undefined,
    notices: [],
  });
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
    <span class="name">{name}</span>
  </div>

  <div class="box">
    <ChatComposer
      {composer}
      {words}
      working={false}
      first={false}
      dropping={false}
      id="challenger-{index}"
      sendable={false}
    >
      {#snippet strip()}
        <MenuButton
          label="Agent definition for {name}: {definition?.label ??
            agent.agentDefinitionId}"
          title={definition === undefined
            ? `'${agent.agentDefinitionId}' is not an agent definition this server has. Pick another.`
            : `${definition.label} on ${harnessName}`}
          triggerClass={["pill", definition === undefined && "missing"]
            .filter(Boolean)
            .join(" ")}
          disabled={!editable}
          items={definitions
            .filter((entry) => !entry.main)
            .map((entry) => ({
              id: entry.id,
              label: entry.label,
              current: entry.id === agent.agentDefinitionId,
            }))}
          onpick={(id) => onchange({ ...agent, agentDefinitionId: id })}
        >
          {#snippet trigger()}
            <span class="harness" aria-hidden="true">{letter}</span>
            {#if definition === undefined}
              <IconWarning width="11" height="11" />
            {/if}
            <span>{definition?.label ?? agent.agentDefinitionId}</span>
            <IconAngleDown width="11" height="11" />
          {/snippet}
        </MenuButton>
        <AgentChoicePicker
          value={{ harness: agent.harness, model: agent.model }}
          {instances}
          disabled={!editable}
          label="Harness and model for {name}"
          subject={name}
          onchange={(next) =>
            onchange({ ...agent, harness: next.harness, model: next.model })}
        />
      {/snippet}
    </ChatComposer>
    {#if definition === undefined}
      <p class="flag" role="note">
        <IconWarning width="12" height="12" />
        No agent definition '{agent.agentDefinitionId}' on this server. It was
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
    grid-template-columns: 184px minmax(0, 1fr) 28px;
    gap: 12px;
    align-items: start;
    padding: 10px 12px 10px 16px;
    border-bottom: 1px solid var(--border-muted);
  }
  .lead {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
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
  .name {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .box :global(.box) {
    border-color: var(--border-strong);
  }
  .box :global(.pill) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 9px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/1 var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .box :global(.pill:hover:not(:disabled)) {
    background: var(--overlay-hover);
  }
  .box :global(.pill.missing) {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .harness {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 2px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
    color: var(--text-muted);
    font: 500 9px/1 var(--font-mono);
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
    margin-top: 8px;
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
