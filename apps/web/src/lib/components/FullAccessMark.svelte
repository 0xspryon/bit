<script lang="ts">
  /**
   * The one "full access" mark (goal port P8): a session or a pill whose agent runs any tool
   * without asking. One mark and one word wherever it is drawn — the Agent sessions list, a
   * goal's session picker, a model pill and a harness row — for a Claude Code role that runs
   * `bypassPermissions` (slice 6b) and for every role on Pi, which has no permission gate
   * (D5). Whether it is drawn is `@bit/prompts`' `runsWithFullAccess`, from the one map.
   *
   * Small, in warning colours, never hidden. `shrink` lets it ellipse to "full…" inside a
   * squeezed chip (goal port P1 review, M1) while keeping its box.
   */
  import { FULL_ACCESS_TITLE } from "@bit/prompts";

  let { shrink = false }: { shrink?: boolean } = $props();
</script>

<span class={["full-access", shrink && "shrink"]} title={FULL_ACCESS_TITLE}
  >full access</span
>

<style>
  .full-access {
    flex: none;
    padding: 0 5px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 500 10px/16px var(--font-sans);
    white-space: nowrap;
  }
  .full-access.shrink {
    flex: 0 1 auto;
    min-width: 4.5em;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
