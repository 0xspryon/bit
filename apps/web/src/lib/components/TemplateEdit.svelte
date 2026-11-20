<script lang="ts">
  /**
   * One template, editable (A10 T3's Edit): the operator's text as textareas, and each locked
   * block as a whole-line chip between them — dashed, with a lock, never editable or
   * deletable. A block moves one line up or down with its arrows; its hover says why it is
   * locked. A gap with no text beside it (before a leading block, between two blocks) offers
   * "Add text here".
   *
   * **Variables read as chips in the text** (fix 1, T3): behind each textarea is a mirror of
   * its text, same font, padding and wrapping, in which every `{{ V.name }}` the spec
   * declares is tinted as a chip. The textarea itself stays plain text over it, transparent,
   * so typing, selection and the keyboard are the browser's own — no rich-text editor.
   *
   * {@link insert} puts text at the cursor of the textarea the operator last **put the cursor
   * in** — by typing, clicking, selecting or moving it with a key — or at the end of the last
   * text part when none has been. Focus alone does not move it (fix 1, M5): tabbing through a
   * later textarea on the way to the variables panel leaves the insertion where it was.
   */
  import type { PromptTemplate } from "@bit/contracts";
  import type { TemplateSpec } from "@bit/prompts";
  import { tick } from "svelte";

  import { IconLock } from "../icons";
  import {
    addTextAt,
    blockLabel,
    canMove,
    highlightPieces,
    insertText,
    keyMovesCursor,
    moveBlock,
    setText,
    textGaps,
  } from "../promptEditor";

  let {
    template,
    spec,
    label,
    emptyPlaceholder = "Write what this agent should do…",
    readonly = false,
    onchange,
  }: {
    template: PromptTemplate;
    spec: TemplateSpec;
    /** The textareas' accessible name: "Opening", "Brief". */
    label: string;
    /** What an empty text part shows. */
    emptyPlaceholder?: string;
    /** Nothing can be changed: a record that cannot be read until it is reset. */
    readonly?: boolean;
    onchange: (next: PromptTemplate) => void;
  } = $props();

  let root: HTMLElement | undefined = $state();
  /** Where the operator last put the cursor, or nothing yet. */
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
    if (readonly) return;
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
  let known = $derived(new Set(spec.variables.map((each) => each.name)));
  /** An empty template (an empty-allowed follow-up) still offers one textarea. */
  let shown = $derived<PromptTemplate>(
    template.length === 0 ? [{ kind: "text", text: "" }] : template,
  );
  const rowsOf = (value: string): number =>
    Math.max(2, value.split("\n").length + 1);
</script>

<div class="template" bind:this={root}>
  {#each shown as part, index (index)}
    {#if gaps.has(index) && !readonly}
      <button
        type="button"
        class="add"
        onclick={() => onchange(addTextAt(template, index))}
        >+ Add text here</button
      >
    {/if}
    {#if part.kind === "text"}
      <div class="field">
        <!-- The mirror: the same text, with each declared variable tinted as a chip. -->
        <div class="mirror" aria-hidden="true">
          {#each highlightPieces(part.text, known) as piece, at (at)}{#if piece.kind === "variable"}<mark
                class="chip-var"
                data-variable={piece.name}>{piece.text}</mark
              >{:else}{piece.text}{/if}{/each}{"\u200b"}
        </div>
        <textarea
          class="text"
          data-part={index}
          aria-label={label}
          placeholder={emptyPlaceholder}
          spellcheck="false"
          {readonly}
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
          onkeyup={(event) => {
            if (keyMovesCursor(event.key)) remember(index, event.currentTarget);
          }}
          onclick={(event) => remember(index, event.currentTarget)}
          onselect={(event) => {
            // A real selection the operator made. A collapsed one is a caret, which click
            // and keyup already place; some engines fire `select` for a caret set by script.
            const area = event.currentTarget;
            if (area.selectionStart !== area.selectionEnd)
              remember(index, area);
          }}></textarea>
      </div>
    {:else}
      {@const name = blockLabel(spec, part.block)}
      {@const why =
        spec.blocks.find((each) => each.id === part.block)?.why ?? ""}
      <div
        class="block"
        data-block={part.block}
        title={`${why} It can't be edited or deleted.`}
      >
        <span class="block-head">
          <IconLock width="12" height="12" />
          <span class="block-name">{name}</span>
        </span>
        <span class="block-why">{why}</span>
        <span class="block-tail">
          <span class="app">app</span>
          {#if !readonly}
            <span class="moves">
              <button
                type="button"
                class="move"
                aria-label={`Move ${name} up a line`}
                disabled={!canMove(template, index, "up")}
                onclick={() => onchange(moveBlock(template, index, "up"))}
                >↑</button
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
          {/if}
        </span>
      </div>
    {/if}
  {/each}
  {#if gaps.has(template.length) && !readonly}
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
    min-width: 0;
  }
  .field {
    position: relative;
    min-width: 0;
    border-radius: 6px;
    background: var(--bg-base);
  }
  /*
   * The mirror and the textarea must lay text out identically — same box, font, padding,
   * border width, wrapping — so a chip sits exactly under its token.
   */
  .mirror,
  .text {
    box-sizing: border-box;
    margin: 0;
    padding: 8px 10px;
    border: 1px solid transparent;
    font: 400 13px/20px var(--font-mono);
    letter-spacing: normal;
    white-space: pre-wrap;
    overflow-wrap: break-word;
    word-break: normal;
    tab-size: 8;
  }
  .mirror {
    position: absolute;
    inset: 0;
    overflow: hidden;
    color: transparent;
    pointer-events: none;
  }
  .chip-var {
    border-radius: 3px;
    background: var(--state-bg-info);
    box-shadow: 0 0 0 1px var(--state-border-info);
    color: transparent;
  }
  .text {
    position: relative;
    display: block;
    width: 100%;
    border-color: var(--border-muted);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    resize: none;
    field-sizing: content;
  }
  .text:focus-visible {
    border-color: var(--border-focus);
    outline: 1px solid var(--border-focus);
  }
  .text[readonly] {
    color: var(--text-muted);
  }
  .block {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    min-width: 0;
    padding: 6px 8px 6px 10px;
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--icon-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .block-head {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .block-name {
    color: var(--text-base);
    font-weight: 500;
  }
  .block-why {
    flex: 1 1 120px;
    min-width: 0;
    overflow: hidden;
    color: var(--text-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The arrows stay inside the chip: they wrap with the label, never past the border. */
  .block-tail {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .app {
    padding: 1px 6px;
    border: 1px solid var(--border-muted);
    border-radius: 999px;
    color: var(--text-faint);
    font: 400 11px/14px var(--font-mono);
  }
  .moves {
    display: flex;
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
