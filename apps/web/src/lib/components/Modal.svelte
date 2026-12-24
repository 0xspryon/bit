<script lang="ts">
  /**
   * The titled card every form and question dialog is drawn in: a scrim, a heading, a
   * padded body and a footer of actions. It owns the Escape key and the Tab trap, and takes
   * its focus rules from `dialogFocus`.
   *
   * It renders at the end of `<body>`, not where it is written, and answers keys only while
   * it is the dialog on top: both are `dialogLayer`'s, shared with `HarnessDialog`, so a
   * dialog opened from inside another is drawn over it and one Escape closes only it.
   *
   * The options below exist for {@link ErrorDialog}, which is this card saying "the server
   * refused that" rather than asking anything. Every one defaults to what the form and
   * question dialogs already had, so they are unchanged by it.
   */
  import { untrack, type Snippet } from "svelte";
  import { holdFocus } from "../dialogFocus";
  import { dialogKeydown, enterLayer, toBody } from "../dialogLayer";
  import { IconClose } from "../icons";

  let {
    title,
    onclose,
    body,
    footer,
    refusal = "",
    refusalMore,
    role = "dialog",
    describedby,
    scrimCloses = false,
    closeButton = true,
    closeDisabled = false,
    plain = false,
    width = 560,
    maxHeight = 640,
    opener = null,
    heading,
  }: {
    /** The heading, and the dialog's accessible name. */
    title: string;
    /**
     * The heading drawn in place of `title`'s plain text, for a heading with marks beside it
     * (A10 T7b: the name in mono, the role and file-missing chips inline). `title` stays the
     * dialog's accessible name.
     */
    heading?: Snippet | undefined;
    onclose: () => void;
    body: Snippet;
    footer: Snippet;
    /**
     * Why what the dialog asked for was refused; empty while nothing was. Drawn between the
     * body and the buttons, outside what scrolls (round runlimit): at the end of the body it
     * sat under the fold of a long one, and pressing the button looked like nothing.
     */
    refusal?: string;
    /** What follows the refusal: where what refused it is changed. */
    refusalMore?: Snippet | undefined;
    /**
     * `alertdialog` for a dialog that interrupts to say something went wrong, so a screen
     * reader announces it as urgent; `dialog` for everything that asks or collects.
     */
    role?: "dialog" | "alertdialog";
    /** The id of the element in `body` that is the dialog's message, for `aria-describedby`. */
    describedby?: string;
    /**
     * Whether a click on the scrim closes it. Off by default: a form or a question about
     * deleting something should not be lost to a stray click. A dialog that holds nothing
     * to lose — `HarnessDialog`, `ErrorDialog` — turns it on.
     */
    scrimCloses?: boolean;
    /** The header's ×. A dialog whose footer is its one way out leaves it off. */
    closeButton?: boolean;
    /**
     * While true, the × is disabled and Escape does not close (bug-forge C2 fix 1, N2): a
     * dialog waiting on a request it cannot take back — the Run dialog's start — matches
     * its disabled Cancel. The caller says why in the dialog, so nothing is silently
     * ignored.
     */
    closeDisabled?: boolean;
    /** No rules between the heading, the body and the footer: a short question (A14 P9). */
    plain?: boolean;
    /** The panel's width in px, before the window narrows it. */
    width?: number;
    /** The panel's tallest, in px, before the window shortens it (slice 5b fix 1, L9). */
    maxHeight?: number;
    /**
     * The control that opened it, when the caller knows. Otherwise it is whatever has focus
     * as the dialog mounts, which for a refusal that arrives after a request is not always
     * the control that sent it: see `dialogFocus`, "The opener can be named".
     */
    opener?: HTMLElement | null;
  } = $props();

  let panel = $state<HTMLElement | null>(null);
  /**
   * Whether the layer is in `<body>` yet, which is when the panel may render into it.
   *
   * A child's attachment runs before its parent's. Rendered at once, a dialog opened from
   * inside this one in the same update would have its layer appended first, and be drawn
   * under this one — which would have the keyboard, and close both on one Escape. Rendered
   * after the move, as `HarnessDialog`'s is, it can only follow this one into `<body>`.
   */
  let moved = $state(false);

  /*
   * Focus goes into the dialog when it opens, onto the panel itself and no control, and
   * back to the opener — or to a marked survivor when the opener was deleted — when it
   * closes. Both rules, and why each is the way it is, are `dialogFocus`'s, shared with the
   * harness picker's dialog so the two cannot drift. Focus goes in only once every dialog
   * drawn under this one has taken it, which `dialogLayer` orders.
   */
  $effect(() => {
    if (panel === null) return;
    const mounted = panel;
    // Only the panel mounting is a reason to run this; a new `opener` is not.
    return untrack(() => enterLayer(mounted, () => holdFocus(mounted, opener)));
  });
</script>

<svelte:window
  onkeydown={(event) =>
    dialogKeydown(event, panel, () => {
      if (!closeDisabled) onclose();
    })}
/>

<!--
  The origin stays where the caller wrote the dialog; the layer inside it moves to the end
  of `<body>` as it mounts, and the panel renders only once it is there. See `dialogLayer`.
-->
<div class="origin" hidden>
  <div class="layer" {@attach toBody(() => (moved = true))}>
    {#if moved}
      <div class="scrim">
        {#if scrimCloses}
          <!--
            The outside of the panel, as a control, as `HarnessDialog` draws it: out of the
            tab order, because Escape is the keyboard's way out.
          -->
          <button
            class="dismiss"
            type="button"
            tabindex="-1"
            aria-label="Close"
            onclick={onclose}
          ></button>
        {/if}
        <div
          class={["panel", plain && "plain"]}
          {role}
          aria-modal="true"
          aria-label={title}
          aria-describedby={describedby}
          tabindex="-1"
          style:--modal-width={`${width}px`}
          style:--modal-max-height={`${maxHeight}px`}
          bind:this={panel}
        >
          <header>
            {#if heading === undefined}
              <h2>{title}</h2>
            {:else}
              <div class="heading">{@render heading()}</div>
            {/if}
            {#if closeButton}
              <button
                class="x"
                type="button"
                onclick={onclose}
                disabled={closeDisabled}
                aria-label="Close"
              >
                <IconClose width="12" height="12" />
              </button>
            {/if}
          </header>
          <div class="body">{@render body()}</div>
          {#if refusal !== ""}
            <div class="refusal" role="alert">
              <p>{refusal}</p>
              {@render refusalMore?.()}
            </div>
          {/if}
          <footer>{@render footer()}</footer>
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  /* In `<body>` it is one more child of a block box; it should not be a box at all. */
  .layer {
    display: contents;
  }
  /*
   * One row, as tall as the window less the padding, and no taller: a grid row otherwise
   * grows to its content, and then the panel's `max-height: 100%` is a percentage of a
   * panel-sized row and never binds — a long body pushed the footer, and its one way out,
   * off the bottom of the window. `minmax(0, …)` lets the row be shorter than the panel's
   * content, so the panel is the one that gives, and its body scrolls.
   */
  .scrim {
    position: fixed;
    inset: 0;
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    grid-template-columns: minmax(0, 1fr);
    place-items: center;
    padding: 24px;
    background: var(--overlay-scrim);
    z-index: 50;
    animation: fade var(--dur-fade) ease-out;
  }
  .dismiss {
    position: absolute;
    inset: 0;
    border: 0;
    background: transparent;
    cursor: default;
  }
  .panel {
    position: relative;
    width: min(100%, var(--modal-width));
    max-height: min(100%, var(--modal-max-height, 640px));
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-xl);
    background: var(--bg-base);
    box-shadow: var(--elevation-overlay);
    animation: rise var(--dur-panel) var(--ease-panel);
  }
  /* A container that is focused so Tab starts inside it, not a control: no ring. */
  .panel:focus {
    outline: none;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 18px;
    border-bottom: 1px solid var(--border-muted);
  }
  h2 {
    margin: 0;
    font: 530 15px/20px var(--font-sans);
  }
  .heading {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    min-width: 0;
  }
  .x {
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--icon-muted);
    font-size: 17px;
    cursor: pointer;
  }
  .x:hover:not(:disabled) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .x:disabled {
    cursor: default;
    opacity: 0.45;
  }
  .body {
    padding: 18px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  /* It keeps its height while the body gives; a very long one scrolls from its first line. */
  .refusal {
    flex: none;
    max-height: 160px;
    overflow: auto;
    padding: 12px 18px;
    border-top: 1px solid var(--state-border-danger);
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font: 400 12px/17px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .refusal p {
    margin: 0;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 14px 18px;
    border-top: 1px solid var(--border-muted);
  }
  .plain header {
    padding-bottom: 0;
    border-bottom: 0;
  }
  .plain .body {
    padding-top: 10px;
  }
  .plain footer {
    padding-top: 0;
    border-top: 0;
  }
  @keyframes fade {
    from {
      opacity: 0;
    }
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(8px) scale(0.99);
    }
  }
</style>
