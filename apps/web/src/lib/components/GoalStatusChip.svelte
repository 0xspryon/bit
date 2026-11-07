<script lang="ts">
  /**
   * A goal's status as a chip (A9 H1c): the title bar shows it for a goal that is no longer
   * running — "Completed" with a check, "Ended" with a flag. A running goal shows none: its
   * tabs already say so.
   *
   * Monochrome, and the word carries the meaning. Colour stays with what needs the operator.
   */
  import type { GoalStatus } from "@bit/contracts";
  import { IconCheck, IconFlag } from "../icons";
  import { statusLabel } from "../goalFormat";

  let { status }: { status: GoalStatus } = $props();
</script>

<span class={["chip", status === "active" ? "open" : "ended"]}>
  {#if status === "met"}
    <IconCheck width="11" height="11" />
  {:else if status === "abandoned"}
    <IconFlag width="11" height="11" />
  {/if}
  {statusLabel(status)}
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
</style>
