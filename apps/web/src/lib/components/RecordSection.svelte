<script lang="ts">
  /**
   * One titled block of an observation's record: the small capitals heading, how many it
   * holds, and what the block offers at the heading's right. The panel and the observation's
   * own page draw the same one.
   */
  import type { Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";

  let {
    title,
    count,
    note,
    end,
    children,
    ...rest
  }: {
    title: string;
    count?: number | undefined;
    /** A few words beside the heading: how the block is ordered, where it came from. */
    note?: string | undefined;
    end?: Snippet | undefined;
    children: Snippet;
  } & Omit<HTMLAttributes<HTMLElement>, "title" | "children"> &
    Record<`data-${string}`, unknown> = $props();
</script>

<section {...rest}>
  <div class="head">
    <h3>
      {title}{#if count !== undefined}{" "}<span class="count">{count}</span
        >{/if}{#if note !== undefined}{" "}<span class="note">{note}</span>{/if}
    </h3>
    {@render end?.()}
  </div>
  {@render children()}
</section>

<style>
  section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-mono);
    letter-spacing: 0;
  }
  .note {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    letter-spacing: 0;
    text-transform: none;
  }
</style>
