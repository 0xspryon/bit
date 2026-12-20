<script lang="ts">
  /**
   * The model pill: `Claude Code · z.ai › GLM-5.3 Flash › High` — instance, model and
   * thinking level in one chip (A6, A7, A9, A10). Every Harness · Model · Thinking selector
   * is headed by it, in a chat's strip or outside one (H6's chain rows, T1's defaults).
   *
   * - **Harness** is the instance's display name (goal port, H1): two Claude Code instances
   *   are two harnesses, and a driver's short code would make them read the same.
   * - **Model** is the model's display name — its configured label, else the provider's own
   *   name, never an alias (`modelDisplayName`, follow-ups A); the id when the caller has no
   *   name for it. `""` reads "No model".
   * - **Thinking** is the chosen level's label ("High", "Default"), when the model
   *   offers one. A model with no such option shows two segments.
   * - **Full access** marks a pill whose role runs any tool without asking on its instance
   *   (the one mark, goal port P8: every role on Pi, which has no permission gate, D5; on
   *   Claude Code a worker, the goal agent or the main agent, slice 6b). The caller decides
   *   it from `@bit/prompts`' one map (`isFullAccess`).
   *
   * Two kinds: a **button** that opens a picker (`expanded`, `onclick`), and a **held** chip
   * for a model that cannot be changed from here.
   *
   * **`wrap`, in a chat's composer strip** (er fix 1, L4): the parts break onto a second line
   * of the chip, each whole, rather than ellipsing. At 768 an attempt's composer is about
   * 280px wide, and `Pi · z.ai › GLM-5.3-Flash › Default` with its full-access mark read
   * "Pi …" and "full a…" there. A part goes to the next line with the separator that follows
   * it, so no line starts with "›". Elsewhere (a settings row, where the column is fixed and
   * a one-line pill keeps the rows even) the chip stays one line and ellipses as before.
   */
  import { IconAngleDown } from "../icons";
  import FullAccessMark from "./FullAccessMark.svelte";

  /** How much of a long model name stays readable when the pill is squeezed. */
  const MODEL_MIN_CHARACTERS = 16;
  /**
   * How much of the thinking level stays readable: every level's label whole ("Extra high",
   * the longest, is 10), so a chain row at 1024 reads "Extra high", not "Ext…" (goal port P2
   * review). Was 12 for "Pi's default", now labelled "Default" (bug-forge 3).
   */
  const THINKING_MIN_CHARACTERS = 10;

  let {
    harness,
    model,
    modelLabel,
    thinking,
    fullAccess = false,
    accessMark = "inside",
    kind = "button",
    wrap = false,
    expanded = false,
    switching = false,
    warning = false,
    label,
    title,
    onclick,
    trigger = $bindable(null),
  }: {
    /** The instance's display name; `""` leaves the segment out. */
    harness: string;
    /** The model id; `""` reads "No model". */
    model: string;
    /** What a screen calls {@link model}. Absent: the id. */
    modelLabel?: string | undefined;
    /** The thinking level's label, when the model offers one: the third segment. */
    thinking?: string | undefined;
    /** The pill's role runs with full access on its instance (`isFullAccess`). */
    fullAccess?: boolean;
    /**
     * Where the full-access mark is drawn: in the chip, or by the caller beside it (a
     * settings row at 1024, whose column leaves the chip no room for the mark and a
     * readable model name; P1 review, M1). Either way the chip's accessible name says it.
     */
    accessMark?: "inside" | "outside";
    kind?: "button" | "held";
    /** The parts wrap, each whole, rather than ellipse: a chat's composer strip. */
    wrap?: boolean;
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
     * 2.5.3).
     */
    label?: string | undefined;
    title?: string | undefined;
    onclick?: (() => void) | undefined;
    /** The button, which a dialog hands focus back to when it closes. */
    trigger?: HTMLButtonElement | null;
  } = $props();

  let modelWords = $derived(model === "" ? "No model" : (modelLabel ?? model));
  /**
   * The model's name keeps its first {@link MODEL_MIN_CHARACTERS} characters (all of a
   * shorter name) however narrow the row: the instance, the level and the full-access mark
   * ellipse first (goal port P1 review, M1: at 1024 a Pi pill in Goal defaults had left the
   * model 7 px). The chip's face is monospaced, so a count of characters is a width.
   */
  let modelMinWidth = $derived(
    `${String(Math.min([...modelWords].length, MODEL_MIN_CHARACTERS))}ch`,
  );
  /** The level keeps its whole label, up to {@link THINKING_MIN_CHARACTERS}. */
  let thinkingMinWidth = $derived(
    thinking === undefined
      ? undefined
      : `${String(Math.min([...thinking].length, THINKING_MIN_CHARACTERS))}ch`,
  );
  /** The pill's words as a sighted user reads them, separators included. */
  let visible = $derived(
    [
      ...(harness === "" ? [] : [harness]),
      modelWords,
      ...(thinking === undefined || thinking === "" ? [] : [thinking]),
    ].join(" › ") + (fullAccess ? " (full access)" : ""),
  );
</script>

{#snippet wrapped()}
  <!-- Whitespace between a part's spans is not laid out (a flex box), and is read. -->
  {#if harness !== ""}
    <span class="part">
      <span class="harness">{harness}</span>
      <span class="sep" aria-hidden="true">›</span>
    </span>
  {/if}
  <span class="part">
    <span class="model">{modelWords}</span>
    {#if thinking !== undefined && thinking !== ""}
      <span class="sep" aria-hidden="true">›</span>
    {/if}
  </span>
  {#if thinking !== undefined && thinking !== ""}
    <span class="part"><span class="thinking">{thinking}</span></span>
  {/if}
  {#if fullAccess && accessMark === "inside"}
    <FullAccessMark />
  {/if}
{/snippet}

{#snippet segments()}
  {#if wrap}
    {@render wrapped()}
  {:else}
    {@render oneLine()}
  {/if}
{/snippet}

{#snippet oneLine()}
  {#if harness !== ""}
    <span class="harness">{harness}</span>
    <span class="sep" aria-hidden="true">›</span>
  {/if}
  <span class="model" style:min-width={modelMinWidth}>{modelWords}</span>
  {#if thinking !== undefined && thinking !== ""}
    <span class="sep" aria-hidden="true">›</span>
    <span class="thinking" style:min-width={thinkingMinWidth}>{thinking}</span>
  {/if}
  {#if fullAccess && accessMark === "inside"}
    <FullAccessMark shrink />
  {/if}
{/snippet}

{#if kind === "button"}
  <button
    class={[
      "chip",
      wrap && "wrap",
      switching && "switching",
      warning && "warning",
    ]}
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
  <span class={["chip", "held", wrap && "wrap", warning && "warning"]} {title}>
    {@render segments()}
  </span>
{/if}

<style>
  /* A6's pill: 28px, a hairline border, harness › model › thinking. */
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
    max-width: 360px;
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
  /*
   * Who gives way when the row is short of room (M1): the model's name keeps its first 16
   * characters, all of a shorter one, and the level its whole label (their inline
   * `min-width`s); the instance's name and the full-access mark ellipse down to a few
   * characters each. The
   * whole pill is in the button's accessible name and in the picker it opens.
   */
  .harness {
    flex: 0 1 auto;
    min-width: 3ch;
    max-width: 150px;
    overflow: hidden;
    color: var(--text-muted);
    font-family: var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sep {
    flex: none;
    color: var(--icon-muted);
  }
  .model {
    flex: 0 1 auto;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .thinking {
    flex: 0 1 auto;
    min-width: 3ch;
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /*
   * `wrap` (er fix 1, L4): the chip grows a line instead of squeezing a part. Each part keeps
   * its words whole and takes the separator after it along; a part wider than the whole
   * strip — a very long model name — still ellipses, at the strip's width.
   */
  .chip.wrap {
    flex-wrap: wrap;
    row-gap: 2px;
    height: auto;
    min-height: 28px;
    max-width: 100%;
    padding: 4px 9px;
  }
  .part {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
  }
  .wrap .harness,
  .wrap .model,
  .wrap .thinking {
    min-width: 0;
    max-width: 100%;
  }
  .chip :global(.caret) {
    flex: none;
    color: var(--icon-muted);
  }
</style>
