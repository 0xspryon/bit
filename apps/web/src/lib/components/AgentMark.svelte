<script lang="ts">
  /**
   * How an agent of a planner round stands, as a mark (A25 S17). The marks differ by shape,
   * so they can be told apart without colour; the word is beside it or in its label.
   */
  import type { AgentMarkKind } from "../plannerView.svelte";
  import { IconCheck, IconClose } from "../icons";

  let { mark }: { mark: AgentMarkKind } = $props();
</script>

<span class={["mark", mark]} data-mark={mark} aria-hidden="true">
  {#if mark === "done"}
    <IconCheck width="11" height="11" />
  {:else if mark === "failed"}
    <IconClose width="11" height="11" />
  {:else if mark === "refused"}
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
      <circle cx="6" cy="6" r="4.75" stroke="currentColor" stroke-width="1.5" />
      <path d="M2.7 9.3 9.3 2.7" stroke="currentColor" stroke-width="1.5" />
    </svg>
  {:else if mark === "unchecked"}
    <span class="question">?</span>
  {:else}
    <span class={["glyph", mark]}></span>
  {/if}
</span>

<style>
  .mark {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 13px;
    color: var(--icon-muted);
  }
  .mark.failed,
  .mark.refused {
    color: var(--state-fg-danger);
  }
  .mark.unchecked {
    color: var(--state-fg-warning);
  }
  .question {
    font: 600 12px/12px var(--font-sans);
  }
  .glyph {
    box-sizing: border-box;
    width: 9px;
    height: 9px;
    border: 1.5px solid currentColor;
    border-radius: 50%;
  }
  .glyph.running {
    width: 7px;
    height: 7px;
    border: 0;
    background: var(--running-fg);
  }
  .glyph.not_run {
    border-style: dashed;
  }
  .glyph.skipped {
    height: 0;
    border-width: 1.5px 0 0;
    border-radius: 0;
  }
  .glyph.interrupted {
    width: 8px;
    height: 8px;
    border-radius: 2px;
  }
</style>
