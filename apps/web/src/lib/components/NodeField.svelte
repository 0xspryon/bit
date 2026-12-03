<script lang="ts">
  /**
   * Where a constraint applies (surface tree ST3b-2): a node of the surface tree by its
   * path, typed and completed from the tree's own paths, or the whole target. Left empty it
   * is the whole target, which the first choice says and the line under the field repeats.
   *
   * The path is typed in the same mono type the New intent form's node box uses, so a path
   * copied from one reads the same in the other.
   */
  import { WHOLE_TARGET_LABEL } from "@bit/contracts";

  import { nodeChoices } from "../constraintsText";

  let {
    id,
    value = $bindable(""),
    paths,
    disabled = false,
  }: {
    id: string;
    value?: string;
    paths: readonly string[];
    disabled?: boolean;
  } = $props();

  let open = $state(false);
  let wrap = $state<HTMLElement | null>(null);

  const choices = $derived(nodeChoices(paths, value));
  const known = $derived(value.trim() === "" || paths.includes(value.trim()));

  const pick = (path: string | null) => {
    value = path ?? "";
    open = false;
  };
</script>

<div
  class="node-field"
  bind:this={wrap}
  onfocusout={(event) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || wrap === null || !wrap.contains(next))
      open = false;
  }}
>
  <input
    {id}
    class="mono"
    type="text"
    autocomplete="off"
    spellcheck="false"
    placeholder="{WHOLE_TARGET_LABEL}, or a node's path"
    bind:value
    {disabled}
    onfocus={() => (open = true)}
    oninput={() => (open = true)}
    onkeydown={(event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        open = false;
      }
    }}
  />
  {#if open && !disabled}
    <ul class="choices" aria-label="Nodes of this target">
      {#each choices as choice (choice.path ?? "")}
        <li>
          <button
            type="button"
            class={[
              "choice",
              choice.path === null ? "whole" : "mono",
              (choice.path ?? "") === value.trim() && "on",
            ]}
            onclick={() => pick(choice.path)}>{choice.label}</button
          >
        </li>
      {/each}
    </ul>
  {/if}
  <p class="where" data-part="where">
    {#if value.trim() === ""}
      {WHOLE_TARGET_LABEL}: given to every agent on this target.
    {:else if known}
      Given to every agent whose intent names this node or one below it.
    {:else}
      No node of this target has this path yet: pick one of the nodes offered.
    {/if}
  </p>
</div>

<style>
  .node-field {
    min-width: 0;
  }
  input {
    display: block;
    box-sizing: border-box;
    width: 100%;
    height: 34px;
    padding: 0 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
  }
  input::placeholder {
    color: var(--text-faint);
    font-family: var(--font-sans);
  }
  input:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .choices {
    max-height: 216px;
    margin: 4px 0 0;
    padding: 0;
    overflow: auto;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-02);
    list-style: none;
  }
  .choice {
    display: block;
    box-sizing: border-box;
    width: 100%;
    padding: 0 10px;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/26px var(--font-sans);
    text-align: left;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  .choice.mono {
    font-family: var(--font-mono);
  }
  .choice:hover,
  .choice:focus-visible,
  .choice.on {
    background: var(--overlay-hover);
    color: var(--text-base);
    outline: none;
  }
  .where {
    margin: 6px 0 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
</style>
