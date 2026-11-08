<script lang="ts">
  /**
   * One template, editable (A10 T3's Edit): the operator's text as textareas, and each locked
   * block as a whole-line chip between them — dashed, with a lock, never editable or
   * deletable. A block moves one line up or down with its arrows; its hover says why it is
   * locked. A gap with no text beside it (before a leading block, between two blocks) offers
   * "Add text here".
   *
   * {@link insert} puts text at the cursor of the textarea last focused — the variable
   * panel's click and the validation banner's "Insert at cursor" — or at the end of the last
   * text part when none has been.
   */
  import type { PromptTemplate } from "@bit/contracts";
  import type { TemplateSpec } from "@bit/prompts";
  import { tick } from "svelte";

  import { IconLock } from "../icons";
  import {
    addTextAt,
    blockLabel,
    canMove,
    insertText,
    moveBlock,
    setText,
    textGaps,
  } from "../promptEditor";

  let {
    template,
    spec,
    label,
    emptyPlaceholder = "Write what this agent should do…",
    onchange,
  }: {
    template: PromptTemplate;
    spec: TemplateSpec;
    /** The textareas' accessible name: "Opening", "Brief". */
    label: string;
    /** What an empty text part shows. */
    emptyPlaceholder?: string;
    onchange: (next: PromptTemplate) => void;
  } = $props();

  let root: HTMLElement | undefined = $state();
  /** Where the cursor was in the textarea last focused, or nothing yet. */
  let cursor:
    | { readonly index: number; readonly start: number; readonly end: number }
    | undefined;

  const remember = (index: number, area: HTMLTextAreaElement) => {
    cursor = {
      index,
      start: area.selectionStart,
      end: area.selectionEnd,
    };
  };

  /** Types `value` at the remembered cursor, then puts the cursor after it. */
  export async function insert(value: string): Promise<void> {
    const result = insertText(template, value, cursor);
    onchange(result.template);
    cursor = {
      index: result.index,
      start: result.cursor,
      end: result.cursor,
    };
    await tick();
    const area = root?.querySelector<HTMLTextAreaElement>(
      `textarea[data-part="${String(result.index)}"]`,
    );
    if (area !== null && area !== undefined) {
      area.focus();
      area.setSelectionRange(result.cursor, result.cursor);
    }
  }

  let gaps = $derived(new Set(textGaps(template)));
  /** An empty template (an empty-allowed follow-up) still offers one textarea. */
  let shown = $derived<PromptTemplate>(
    template.length === 0 ? [{ kind: "text", text: "" }] : template,
  );
  const rowsOf = (value: string): number =>
    Math.max(2, value.split("\n").length + 1);
</script>

<div class="template" bind:this={root}>
  {#each shown as part, index (index)}
    {#if gaps.has(index)}
      <button
        type="button"
        class="add"
        onclick={() => onchange(addTextAt(template, index))}
        >+ Add text here</button
      >
    {/if}
    {#if part.kind === "text"}
      <textarea
        class="text"
        data-part={index}
        aria-label={label}
        placeholder={emptyPlaceholder}
        spellcheck="false"
        rows={rowsOf(part.text)}
        value={part.text}
        oninput={(event) => {
          const area = event.currentTarget;
          remember(index, area);
          onchange(
            template.length === 0
              ? [{ kind: "text", text: area.value }]
              : setText(template, index, area.value),
          );
        }}
        onfocus={(event) => remember(index, event.currentTarget)}
        onkeyup={(event) => remember(index, event.currentTarget)}
        onclick={(event) => remember(index, event.currentTarget)}
        onselect={(event) => remember(index, event.currentTarget)}></textarea>
    {:else}
      {@const name = blockLabel(spec, part.block)}
      {@const why =
        spec.blocks.find((each) => each.id === part.block)?.why ?? ""}
      <div
        class="block"
        data-block={part.block}
        title={`${why} It can't be edited or deleted.`}
      >
        <IconLock width="12" height="12" />
        <span class="block-name">{name}</span>
        <span class="block-why">{why}</span>
        <span class="app">app</span>
        <span class="moves">
          <button
            type="button"
            class="move"
            aria-label={`Move ${name} up a line`}
            disabled={!canMove(template, index, "up")}
            onclick={() => onchange(moveBlock(template, index, "up"))}>↑</button
          >
          <button
            type="button"
            class="move"
            aria-label={`Move ${name} down a line`}
            disabled={!canMove(template, index, "down")}
            onclick={() => onchange(moveBlock(template, index, "down"))}
            >↓</button
          >
        </span>
      </div>
    {/if}
  {/each}
  {#if gaps.has(template.length)}
    <button
      type="button"
      class="add"
      onclick={() => onchange(addTextAt(template, template.length))}
      >+ Add text here</button
    >
  {/if}
</div>

<style>
  .template {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .text {
    width: 100%;
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/20px var(--font-mono);
    resize: vertical;
    field-sizing: content;
  }
  .text:focus-visible {
    border-color: var(--border-focus);
    outline: 1px solid var(--border-focus);
  }
  .block {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 6px 8px 6px 10px;
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--icon-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .block-name {
    flex: none;
    color: var(--text-base);
    font-weight: 500;
  }
  .block-why {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .app {
    flex: none;
    padding: 1px 6px;
    border: 1px solid var(--border-muted);
    border-radius: 999px;
    color: var(--text-faint);
    font: 400 11px/14px var(--font-mono);
  }
  .moves {
    display: flex;
    flex: none;
    gap: 2px;
  }
  .move {
    width: 22px;
    height: 22px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 4px;
    background: none;
    color: var(--text-muted);
    font: 400 12px/1 var(--font-sans);
    cursor: pointer;
  }
  .move:hover:not(:disabled) {
    background: var(--overlay-hover);
  }
  .move:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .move:focus-visible,
  .add:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .add {
    align-self: flex-start;
    padding: 2px 6px;
    border: none;
    border-radius: 4px;
    background: none;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .add:hover {
    background: var(--overlay-hover);
    color: var(--text-muted);
  }
</style>
