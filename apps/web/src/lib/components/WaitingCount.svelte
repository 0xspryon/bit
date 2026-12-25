<script lang="ts">
  /**
   * How much waits for the operator on a target, beside its name in a list of targets (round
   * needsyou, A21): the rail's dot and count, with the words for a screen reader. Never drawn
   * at 0, nor for a target whose number was not read.
   */
  let { waiting }: { waiting: number } = $props();
</script>

<span class="waiting" data-waiting={waiting} title="{waiting} waiting for you"
  ><span class="dot" aria-hidden="true"></span><span aria-hidden="true"
    >{waiting}</span
  ><span class="visually-hidden">{waiting} waiting for you</span></span
>

<style>
  .waiting {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
    color: var(--state-fg-warning);
    font: 500 12px/16px var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
  }
</style>
