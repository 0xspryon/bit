<script lang="ts">
  /**
   * One titled block of the Finding page (A14): the small capitals heading, a quiet aside
   * beside it, and what the block offers at the heading's right (Copy, the proofs' folder).
   */
  import type { Snippet } from "svelte";

  let {
    title,
    label = title,
    part,
    id,
    count,
    aside,
    end,
    gap = 8,
    children,
  }: {
    title: string;
    /** The block's accessible name. */
    label?: string;
    part?: string | undefined;
    id?: string | undefined;
    /** A figure or a few words in mono beside the title. */
    count?: string | undefined;
    /** Words beside the title, in the text face. */
    aside?: string | undefined;
    end?: Snippet | undefined;
    gap?: number;
    children: Snippet;
  } = $props();
</script>

<section
  {id}
  aria-label={label}
  data-part={part}
  style:gap={`${String(gap)}px`}
>
  <div class="head">
    <h2>{title}</h2>
    {#if count !== undefined}<span class="count">{count}</span>{/if}
    {#if aside !== undefined}<span class="aside">{aside}</span>{/if}
    {#if end !== undefined}<div class="end">{@render end()}</div>{/if}
  </div>
  {@render children()}
</section>

<style>
  section {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-height: 30px;
  }
  h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  .aside {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .end {
    display: flex;
    flex: 1 1 0;
    align-items: center;
    justify-content: flex-end;
    min-width: 0;
  }
</style>
