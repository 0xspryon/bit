<script lang="ts">
  /**
   * What the goal agent saved on the operator's word (A26 S4), in place of the call's folded
   * line: the sentence as saved, where it holds, and the way to it. The record counts as
   * approved at once, so there is nothing to approve or undo here: the operator edits or
   * retires it on its page.
   */
  import type { SavedRecord } from "../chat";
  import { pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import { savedContext } from "../savedReceipt";
  import MarkedText from "./MarkedText.svelte";

  let { saved }: { saved: SavedRecord } = $props();

  const context = savedContext();
  const title = $derived(
    saved.kind === "constraint" ? "Saved as a constraint" : "Saved as a fact",
  );
  const place = $derived(context?.place(saved));
</script>

<section class="receipt" aria-label={title}>
  <div class="head">
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      {#if saved.kind === "constraint"}
        <path d="M12 3 5 6v5c0 4.5 3 8.2 7 10 4-1.8 7-5.5 7-10V6z" />
      {:else}
        <path d="M6 3h12v18l-6-4-6 4z" />
        <path d="m9 10 2 2 4-4" />
      {/if}
    </svg>
    <span class="title">{title}</span>
    {#if place !== undefined}
      <a
        href={pathOf(place)}
        onclick={(event) => {
          if (!routedInApp(event)) return;
          event.preventDefault();
          context?.open(place);
        }}
        >{saved.kind === "constraint"
          ? "Open in Constraints"
          : "Open in Facts"}</a
      >
    {/if}
  </div>
  <p class="text"><MarkedText text={saved.text} /></p>
  <span class="where"
    >Holds on {#if saved.node === null}<b>whole target</b>{:else}<b class="node"
        ><MarkedText text={saved.node} code /></b
      >{/if}{#if saved.rule !== undefined}{` · ${saved.rule} rule`}{/if}</span
  >
</section>

<style>
  .receipt {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px 13px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 9px;
    font: 500 12px/18px var(--font-sans);
  }
  svg {
    flex: none;
    color: var(--icon-base);
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  a {
    flex: none;
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .text {
    margin: 0;
    font: 400 14px/22px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .where {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  b {
    color: var(--text-base);
    font-weight: 400;
  }
  .node {
    font-family: var(--font-mono);
  }
</style>
