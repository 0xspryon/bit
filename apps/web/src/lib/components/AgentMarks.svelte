<script lang="ts">
  /**
   * The marks beside a definition's name (A10 T2, T7): `new` (solid dot) and `changed`
   * (ring) — what moved since the scan before, cleared by the next — and the warnings
   * `file missing` and `name claimed twice`. Shared by the Agents list, a definition's
   * header and the pickers' rows (T1).
   */
  import type { AgentFileState, AgentMark } from "@bit/contracts";
  import { IconWarning } from "../icons";

  let {
    agent,
  }: {
    agent: {
      readonly mark?: AgentMark | null | undefined;
      readonly state?: AgentFileState | undefined;
    };
  } = $props();
</script>

{#if agent.state === "file_missing"}
  <span class="mark warning"
    ><IconWarning width="10" height="10" />file missing</span
  >
{:else if agent.state === "claimed_twice"}
  <span class="mark warning"
    ><IconWarning width="10" height="10" />name claimed twice</span
  >
{:else if agent.state === "file_not_offered"}
  <span
    class="mark warning"
    title="Its file is in the folder but is not offered"
    ><IconWarning width="10" height="10" />not offered</span
  >
{:else if agent.mark === "new"}
  <span class="mark solid"><span class="dot" aria-hidden="true"></span>new</span
  >
{:else if agent.mark === "changed"}
  <span class="mark ring"
    ><span class="ring-dot" aria-hidden="true"></span>changed</span
  >
{/if}

<style>
  .mark {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    height: 18px;
    padding: 0 7px 0 6px;
    box-sizing: border-box;
    border-radius: 9px;
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .solid {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .ring {
    border: 1px solid var(--border-strong);
    color: var(--text-base);
  }
  .warning {
    padding-left: 5px;
    border: 1px solid var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--text-base);
  }
  .ring-dot {
    width: 6px;
    height: 6px;
    box-sizing: border-box;
    border: 1.5px solid var(--text-base);
    border-radius: 50%;
  }
</style>
