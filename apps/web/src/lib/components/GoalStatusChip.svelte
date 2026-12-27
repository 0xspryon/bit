<script lang="ts">
  /**
   * A goal's status as a chip (A9 H1), in the title bar: "Running" with a dot, "Paused",
   * "Completed · Met" with a check, "Completed · Not met" and "Ended by operator" with a flag.
   *
   * The word carries the meaning. **Running is green**, dot and word, as every live running
   * state is (bug-forge 6, 2026-11-28: it was monochrome and absent while running); the
   * other statuses stay monochrome.
   *
   * **While the goal's agents wind down** (slice 6d) the chip says so after its status:
   * "Paused · winding down", "Ended by operator · winding down".
   */
  import type { GoalStatus } from "@bit/contracts";
  import { IconCheck, IconFlag, IconPause } from "../icons";
  import { statusLabel } from "../goalFormat";

  let {
    status,
    windingDown = false,
    label = undefined,
  }: {
    status: GoalStatus;
    windingDown?: boolean;
    /** The status in other words: "Not met · ruled out" (round goaldef). */
    label?: string | undefined;
  } = $props();
</script>

<span
  class={["chip", status]}
  title={status === "paused"
    ? "This goal is paused: it starts no new rounds until it is resumed."
    : undefined}
>
  {#if status === "running"}
    <span class="dot" aria-hidden="true"></span>
  {:else if status === "paused"}
    <IconPause width="10" height="10" />
  {:else if status === "completed_met"}
    <IconCheck width="11" height="11" />
  {:else}
    <IconFlag width="11" height="11" />
  {/if}
  {label ?? statusLabel(status)}{windingDown ? " · winding down" : ""}
</span>

<style>
  .chip {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 12px;
    color: var(--text-base);
    font: 500 12px/1 var(--font-sans);
    white-space: nowrap;
  }
  .chip.running {
    border-color: var(--running-border);
    background: var(--running-bg);
    color: var(--running-fg);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
</style>
