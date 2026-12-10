<script lang="ts">
  /**
   * An intent's status as the Intents table and its filter draw it (bug-forge C1, A9 H4): an
   * 11px mark and the label. The mark is the design's — dashed ring for Proposed, ring for
   * Open, a pulsing dot for Claimed, ✓ ? − for the three outcomes, ⊘ for Closed by planner
   * and × for Rejected — and the label carries the meaning, the mark only reinforces it.
   */
  import type { IntentStatus } from "@bit/contracts";

  import { intentStatusLabel } from "../goalFormat";
  import { IconBan, IconCheck, IconClose, IconPause } from "../icons";

  let {
    status,
    label = true,
    words,
    notConfirmed = false,
    parked = false,
  }: {
    status: IntentStatus;
    /** Draw the words too (the table); the filter's menu draws its own. */
    label?: boolean;
    /**
     * The status in its intent's kind's own words (findings loop F5, A9b K4): "Completed ·
     * Not confirmed" where an exploration says "Completed · Negative". Absent: the status's.
     */
    words?: string | undefined;
    /** A finding intent, fact check or verification that did not confirm: ∅, never −. */
    notConfirmed?: boolean;
    /**
     * Its worker is parked on a report (findings loop F6c): claimed, and nothing of it
     * runs — a pause mark, never the pulsing dot of a running worker.
     */
    parked?: boolean;
  } = $props();
</script>

<span class={["status", status]}>
  <span class="mark" aria-hidden="true">
    {#if status === "proposed"}
      <span class="ring dashed"></span>
    {:else if status === "open"}
      <span class="ring"></span>
    {:else if status === "claimed" && parked}
      <span class="paused" data-parked-mark
        ><IconPause width="9" height="9" /></span
      >
    {:else if status === "claimed"}
      <span class="dot"></span>
    {:else if status === "completed_positive"}
      <IconCheck width="11" height="11" />
    {:else if status === "completed_inconclusive"}
      <span class="glyph">?</span>
    {:else if notConfirmed}
      <span class="glyph empty" data-not-confirmed>∅</span>
    {:else if status === "completed_negative"}
      <span class="glyph minus">−</span>
    {:else if status === "closed_by_planner"}
      <IconBan width="10" height="10" />
    {:else}
      <IconClose width="10" height="10" />
    {/if}
  </span>
  {#if label}{words ?? intentStatusLabel(status)}{/if}
</span>

<style>
  .status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font: 500 12px/16px var(--font-sans);
    color: var(--text-muted);
    white-space: nowrap;
  }
  .status.open,
  .status.claimed {
    color: var(--text-base);
  }
  .status.completed_positive {
    color: var(--text-base);
  }
  .status.rejected {
    color: var(--text-faint);
  }
  .mark {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 11px;
    color: var(--icon-muted);
  }
  .completed_positive .mark {
    color: var(--state-fg-success);
  }
  .rejected .mark {
    color: var(--icon-faint);
  }
  /* Parked on a report (findings loop F6c): a pause where a running worker has its dot. */
  .paused {
    display: inline-flex;
  }
  .ring {
    box-sizing: border-box;
    width: 7px;
    height: 7px;
    border: 1.5px solid var(--text-base);
    border-radius: 50%;
  }
  .ring.dashed {
    border-style: dashed;
    border-color: var(--icon-muted);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-base);
    animation: intent-pulse 1.6s ease-in-out infinite;
  }
  @keyframes intent-pulse {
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
  .glyph {
    font: 600 11px/11px var(--font-sans);
  }
  .glyph.minus {
    font-size: 12px;
  }
</style>
