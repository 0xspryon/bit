<script lang="ts">
  /**
   * An attempt's chip (bug-forge C1, A9 H4b/H4g): 22px, pill-round, the attempt's state in
   * a word or two with a mark. Running is green (bug-forge 6), with its pulsing dot; the next
   * worker still to come is a dashed **Queued** chip; every settled state is neutral.
   *
   * **Its words fit, and are cut only as a last resort** (bug-forge C1 fix 2, L2): the
   * columns it sits in are wide enough for every fixed label, and a free-text one (a
   * planner's stop reason) that is not ends in an ellipsis, whole on hover. The hover title
   * is set only while the words are cut, so a chip that fits says nothing twice.
   */
  import type { AttemptChipKind } from "../goalFormat";
  import { IconBan, IconClock, IconClose, IconPause, IconStop } from "../icons";

  let {
    label,
    kind,
    notConfirmed = false,
  }: {
    label: string;
    kind: AttemptChipKind | "queued";
    /** A result that did not confirm a claim (A12 W8): ∅, never −. */
    notConfirmed?: boolean;
  } = $props();

  /**
   * Gives the label a title while, and only while, it is cut. Reads `label`, so it is
   * attached again when the label changes.
   */
  const titleWhenCut = (node: HTMLElement) => {
    const check = () => {
      if (node.scrollWidth > node.clientWidth) node.title = label;
      else node.removeAttribute("title");
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  };
</script>

<span class={["chip", kind]}>
  <span class="mark" aria-hidden="true">
    {#if kind === "running" || kind === "winding"}
      <span class="dot"></span>
    {:else if kind === "queued"}
      <IconClock width="10" height="10" />
    {:else if kind === "positive"}
      <span class="glyph">+</span>
    {:else if kind === "inconclusive" || kind === "unknown"}
      <span class="glyph">?</span>
    {:else if kind === "negative"}
      <span class="glyph" data-not-confirmed={notConfirmed || undefined}
        >{notConfirmed ? "∅" : "−"}</span
      >
    {:else if kind === "stopped"}
      <IconStop width="8" height="8" />
    {:else if kind === "paused" || kind === "parked"}
      <IconPause width="8" height="8" />
    {:else if kind === "failed"}
      <IconClose width="9" height="9" />
    {:else if kind === "refused"}
      <IconBan width="10" height="10" />
    {/if}
  </span>
  <span class="words" {@attach titleWhenCut}>{label}</span>
</span>

<style>
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    max-width: 100%;
    height: 22px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 11px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
    overflow: hidden;
  }
  /* The label's own box, so the ellipsis applies: a flex item's bare text never ellipses. */
  .words {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mark {
    display: inline-flex;
    flex: none;
    color: var(--icon-muted);
  }
  .mark:empty {
    display: none;
  }
  .glyph {
    font: 600 11px/11px var(--font-sans);
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    animation: chip-pulse 1.6s ease-in-out infinite;
  }
  @keyframes chip-pulse {
    0%,
    100% {
      box-shadow: 0 0 0 0 var(--overlay-pressed);
    }
    50% {
      box-shadow: 0 0 0 4px var(--overlay-pressed);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot {
      animation: none;
    }
  }
  /* Running is green, dot and label, as every live running state is (bug-forge 6). */
  .running {
    border-color: var(--running-border);
    background: var(--running-bg);
    color: var(--running-fg);
  }
  .running .mark {
    color: var(--running-fg);
  }
  .winding {
    border-color: var(--border-strong);
    background: none;
    color: var(--text-base);
  }
  .winding .mark {
    color: var(--text-muted);
  }
  /* Parked on its report (findings loop F6c): waiting, not done — the weight of a live
     state without running's green, since nothing of it runs. */
  .parked {
    border-color: var(--border-strong);
    background: none;
    color: var(--text-base);
  }
  .parked .mark {
    color: var(--text-muted);
  }
  .queued {
    border: 1px dashed var(--border-strong);
    background: none;
  }
  .positive .mark {
    color: var(--state-fg-success);
  }
</style>
