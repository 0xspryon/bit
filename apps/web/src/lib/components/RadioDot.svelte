<script lang="ts">
  /** The mark of a radio row (round contexts4, A24 R9 and R10): a ring, filled when chosen. */
  let { on, off = false }: { on: boolean; off?: boolean } = $props();
</script>

<span class={["dot", { on, off }]} aria-hidden="true"></span>

<style>
  .dot {
    box-sizing: border-box;
    flex: none;
    width: 16px;
    height: 16px;
    border: 1.5px solid var(--text-muted);
    border-radius: 50%;
  }
  .on {
    border: 5px solid var(--text-base);
  }
  .off {
    border-color: var(--border-strong);
  }
</style>
