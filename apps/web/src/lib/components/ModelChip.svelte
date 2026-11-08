<script lang="ts">
  /**
   * The model pill: `oc › openai/gpt-5.6-sol › high` — harness, model and thinking level in
   * one chip (A6, A7, A9, A10). Every Harness · Model · Thinking selector is headed by it, in
   * a chat's strip or outside one (H6's chain rows, T1's defaults, H4f's Suggest a worker).
   *
   * - **Harness** is the short code: `cc` for Claude Code, `oc` for OpenCode, otherwise the
   *   first two letters of the harness's name.
   * - **Model** is the model id, as `provider/model`; `""` reads "No model".
   * - **Thinking** is the model's reasoning level, when the model offers one. A model with no
   *   such option shows two segments.
   *
   * Two kinds: a **button** that opens a picker (`expanded`, `onclick`), and a **held** chip
   * for a model that cannot be changed from here.
   */
  import { harnessShortName } from "../modelPill";
  import { IconAngleDown } from "../icons";

  let {
    harness,
    driver,
    model,
    thinking,
    kind = "button",
    expanded = false,
    switching = false,
    warning = false,
    label,
    title,
    onclick,
    trigger = $bindable(null),
  }: {
    /** The harness's display name: the short code is read from it when no driver is known. */
    harness: string;
    /** The harness's driver (`claude-code`, `opencode`), which names its short code. */
    driver?: string | undefined;
    /** The model id, as `provider/model`; `""` reads "No model". */
    model: string;
    /** The thinking level, when the model offers one: the third segment. */
    thinking?: string | undefined;
    kind?: "button" | "held";
    /** Whether the picker this chip opens is open. */
    expanded?: boolean;
    /** A switch is with the server: the chip shows the model it is still on, quietly. */
    switching?: boolean;
    /** Marked in warning: H6's "same model as …". The words go beside the chip. */
    warning?: boolean;
    /**
     * What the pill is for: "Harness, model and thinking", "Main agent harness, model and
     * thinking". The button's accessible name is this, a colon, then the pill's visible
     * words, so the name a screen reader says includes what a sighted user sees (WCAG
     * 2.5.3): "Harness, model and thinking: cc › claude-sonnet-5 › low".
     */
    label?: string | undefined;
    title?: string | undefined;
    onclick?: (() => void) | undefined;
    /** The button, which a dialog hands focus back to when it closes. */
    trigger?: HTMLButtonElement | null;
  } = $props();

  let short = $derived(harnessShortName(driver, harness));
  /** The pill's words as a sighted user reads them, separators included. */
  let visible = $derived(
    [
      short,
      model === "" ? "No model" : model,
      ...(thinking === undefined || thinking === "" ? [] : [thinking]),
    ].join(" › "),
  );
</script>

{#snippet segments()}
  <span class="harness">{short}</span>
  <span class="sep" aria-hidden="true">›</span>
  <span class="model">{model === "" ? "No model" : model}</span>
  {#if thinking !== undefined && thinking !== ""}
    <span class="sep" aria-hidden="true">›</span>
    <span class="thinking">{thinking}</span>
  {/if}
{/snippet}

{#if kind === "button"}
  <button
    class={["chip", switching && "switching", warning && "warning"]}
    type="button"
    aria-haspopup="dialog"
    aria-expanded={expanded}
    aria-label={label === undefined ? undefined : `${label}: ${visible}`}
    {title}
    bind:this={trigger}
    {onclick}
  >
    {@render segments()}
    <IconAngleDown class="caret" width="11" height="11" />
  </button>
{:else}
  <span class={["chip", "held", warning && "warning"]} {title}>
    {@render segments()}
  </span>
{/if}

<style>
  /* A6's pill: 28px, a hairline border, harness › model › thinking in mono. */
  .chip {
    display: inline-flex;
    /*
     * Shrinks inside `.picker` when the strip is short of room (U6's "Send now" took some
     * at 1024), so the model name ellipses rather than the chip spilling over the caption.
     */
    flex: 0 1 auto;
    min-width: 0;
    align-items: center;
    gap: 6px;
    max-width: 340px;
    height: 28px;
    padding: 0 9px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--text-base);
    font: 400 12px/var(--lh-compact) var(--font-mono);
  }
  button.chip {
    cursor: pointer;
  }
  button.chip:hover,
  button.chip[aria-expanded="true"] {
    background: var(--overlay-hover);
  }
  button.chip:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .chip.held {
    cursor: default;
  }
  /* A switch is with the server: the chip shows the model it is still on, quietly. */
  .chip.switching {
    color: var(--text-muted);
    cursor: progress;
  }
  /* H6: two chain agents on one model are both marked. */
  .chip.warning {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
  }
  .harness {
    flex: none;
    color: var(--text-muted);
  }
  .sep {
    flex: none;
    color: var(--icon-muted);
  }
  .model {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .thinking {
    flex: none;
    color: var(--text-muted);
  }
  .chip :global(.caret) {
    flex: none;
    color: var(--icon-muted);
  }
</style>
