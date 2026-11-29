<script lang="ts">
  /**
   * The agent pill a composer shows before its instance pill (bug-forge C3: A9 H2, A7, A12
   * W1), **shown but disabled** (operator, 2026-11-29): it names the agent definition the
   * session runs as, and it cannot be changed here. The goal chat's agent is chosen by role;
   * a worker's is the one the planner chose for it, and never changes mid-attempt. The
   * importer's own agent chip (A6 D7) is a different control and stays as it is.
   *
   * Drawn as A12 draws it — the agent glyph and the name in mono — in the held look of the
   * instance pill beside it: no caret, not focusable as a control, its reason in its title.
   */
  import { IconRobot } from "../icons";

  let {
    name,
    title = "The agent definition this session runs as. It cannot be changed here.",
  }: {
    /** The definition's name; `""` while it is not known yet. */
    name: string;
    title?: string;
  } = $props();
</script>

<span class="agent-pill" aria-disabled="true" {title}>
  <IconRobot width="12" height="12" aria-hidden="true" />
  <span class="name">{name === "" ? "agent" : name}</span><span
    class="visually-hidden">, the agent it runs as; it cannot be changed</span
  >
</span>

<style>
  .agent-pill {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    max-width: 220px;
    height: 28px;
    padding: 0 9px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
    cursor: default;
  }
  .agent-pill :global(svg) {
    flex: none;
    color: var(--icon-muted);
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
