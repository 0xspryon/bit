<script lang="ts">
  /**
   * A surface node's kind badge (SGP, design G8): `host` outlined, an HTTP method filled,
   * a member's kind filled and muted, a declared protocol's node dashed. On a selected row
   * the filled badges turn outlined, so the row's own fill does not swallow them.
   */
  import type { GraphNode } from "../surfaceGraph";

  let { node, selected = false }: { node: GraphNode; selected?: boolean } =
    $props();
</script>

{#if node.badge !== ""}
  <span class={["badge", node.badgeKind, selected && "outlined"]}
    >{node.badge}</span
  >
{/if}

<style>
  .badge {
    flex: none;
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 5px;
    border: 1px solid transparent;
    border-radius: 4px;
    font: 500 11px/16px var(--font-mono);
    color: var(--text-muted);
    white-space: nowrap;
  }
  .host {
    border-color: var(--border-strong);
  }
  .method {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 600;
  }
  .member {
    background: var(--bg-layer-02);
  }
  .declared {
    border: 1px dashed var(--border-strong);
  }
  .outlined.method,
  .outlined.member {
    background: transparent;
    border-color: var(--border-strong);
  }
</style>
