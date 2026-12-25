<script lang="ts">
  /**
   * Who works on an intent now, and for how long: "Worker 1 · running 6 min", from its running
   * attempt. The clock is this component's own, so a minute passing does not redraw the table.
   */
  import type { IntentView } from "@bit/contracts";

  import { durationText } from "../goalFormat";
  import { workerName } from "../intentText";
  import { ticking } from "../ticking.svelte";

  let { intent }: { intent: IntentView } = $props();

  let running = $derived(
    intent.attemptList.findLast((attempt) => attempt.status === "running"),
  );
  const clock = ticking(() => running !== undefined, 10_000);
</script>

{#if running !== undefined}
  <span data-running
    >{workerName(running)} · running {durationText(
      running.startedAt,
      clock.now,
    )}</span
  >
{/if}

<style>
  span {
    display: block;
    margin-top: 2px;
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
  }
</style>
