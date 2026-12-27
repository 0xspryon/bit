<script lang="ts">
  /**
   * YOLO mode's mark (round yolo1), beside a goal's status in the title bar and in the Goals
   * list: "YOLO", or "YOLO · no fallback" in the warning tone while its fallback main agent
   * cannot stand in. `plain` is the list's: words in line, no pill.
   */
  import type { GoalYoloView } from "@bit/contracts";

  import { yoloMark } from "../yoloText";

  let { yolo, plain = false }: { yolo: GoalYoloView; plain?: boolean } =
    $props();

  let mark = $derived(yoloMark(yolo));
</script>

<span
  class={["mark", { plain, warns: mark.warns }]}
  title={mark.title}
  data-yolo>{mark.label}</span
>

<style>
  .mark {
    display: inline-flex;
    flex: none;
    align-items: center;
    height: 24px;
    padding: 0 10px;
    border: 1px dashed var(--border-strong);
    border-radius: 12px;
    color: var(--text-base);
    font: 600 12px/1 var(--font-sans);
    white-space: nowrap;
  }
  .plain {
    height: 18px;
    padding: 0 6px;
    border-radius: 9px;
    font-size: 11px;
  }
  .warns {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
</style>
