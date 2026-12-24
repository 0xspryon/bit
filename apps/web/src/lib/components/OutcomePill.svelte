<script lang="ts">
  /**
   * An observation's outcome as a pill (A17): the word and its sign, for the list, the panel
   * and the observation's own page. A dismissed positive is muted and struck through, so it
   * never reads as a green positive (round obev, review 2).
   */
  import type { ObservationOutcome } from "@bit/contracts";

  let {
    outcome,
    dismissed = false,
  }: { outcome: ObservationOutcome; dismissed?: boolean } = $props();
</script>

<span
  class={["pill", outcome, dismissed && "dismissed"]}
  data-pill={dismissed ? "dismissed" : outcome}
  ><span class="glyph" aria-hidden="true"
    >{outcome === "positive" ? "+" : outcome === "negative" ? "−" : "?"}</span
  >{outcome}</span
>

<style>
  .pill {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .glyph {
    font: 600 11px/1 var(--font-mono);
  }
  .pill.positive {
    border-color: var(--state-border-success);
    color: var(--state-fg-success);
  }
  .pill.negative {
    border-color: var(--state-border-info);
    color: var(--state-fg-info);
  }
  .pill.positive.dismissed {
    border-color: var(--border-strong);
    color: var(--text-faint);
    text-decoration: line-through;
  }
</style>
