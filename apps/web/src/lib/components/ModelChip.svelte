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
   * - **Thinking** is the chosen level's label ("High", "Pi's default"), when the model
   *   offers one. A model with no such option shows two segments.
   * - **Full access** marks an instance whose agents have no permission gate (Pi: bash, edit
   *   and write always run; decision D5 of the goal port).
   *
   * Two kinds: a **button** that opens a picker (`expanded`, `onclick`), and a **held** chip
   * for a model that cannot be changed from here.
   */
  import { IconAngleDown } from "../icons";

  /** How much of a long model name stays readable when the pill is squeezed. */
  const MODEL_MIN_CHARACTERS = 16;
  /**
   * How much of the thinking level stays readable: every level's label whole ("Pi's
   * default" is 12), so a chain row at 1024 reads "Pi's default", not "Pi…" (goal port P2
   * review).
   */
  const THINKING_MIN_CHARACTERS = 12;

  let {
    harness,
    model,
    modelLabel,
    thinking,
    fullAccess = false,
    accessMark = "inside",
    kind = "button",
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
    /** The instance runs its agents with no permission gate (D5). */
    fullAccess?: boolean;
    /**
     * Where the full-access mark is drawn: in the chip, or by the caller beside it (a
     * settings row at 1024, whose column leaves the chip no room for the mark and a
     * readable model name; P1 review, M1). Either way the chip's accessible name says it.
     */
    accessMark?: "inside" | "outside";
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

{#snippet segments()}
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
    <span
      class="access"
      title="Full access: this harness has no permission gate, so its agents' shell, edit and write tools always run."
      >full access</span
    >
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
   * D5: Pi has no permission gate. Small, and in warning colours, never hidden: squeezed,
   * it ellipses to "full…" but keeps its box.
   */
  .access {
    flex: 0 1 auto;
    min-width: 4.5em;
    overflow: hidden;
    padding: 0 5px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 500 10px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chip :global(.caret) {
    flex: none;
    color: var(--icon-muted);
  }
</style>
