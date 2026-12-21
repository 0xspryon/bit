<script lang="ts">
  /**
   * A list's pager (round obev): the range, rows per page, previous, the page numbers and
   * next — the markup and look of Agent sessions' pager (A7), as one component for the
   * Observations page and the Event log. Below 999 px it drops the "Rows per page" label and
   * keeps only the first and last page around the current one (O2, E2).
   */
  import { pagerPages } from "../agentSessions";
  import { IconAngleDown } from "../icons";
  import MenuButton from "./MenuButton.svelte";

  let {
    page,
    pageSize,
    total,
    shown,
    sizes,
    onpage,
    onsize,
  }: {
    page: number;
    pageSize: number;
    /** How many rows the filters leave. */
    total: number;
    /** How many rows this page holds. */
    shown: number;
    sizes: readonly number[];
    onpage: (page: number) => void;
    onsize: (size: number) => void;
  } = $props();

  let pages = $derived(Math.max(1, Math.ceil(total / pageSize)));
  let first = $derived((page - 1) * pageSize + 1);
  let range = $derived(
    total === 0
      ? "0 of 0"
      : `${String(first)}–${String(first + shown - 1)} of ${total.toLocaleString("en-GB")}`,
  );
  /** The narrow pager's numbers: the first, the current, the last, with gaps. */
  let narrowPages = $derived.by(() => {
    const keep = [...new Set([1, page, pages])].sort((a, b) => a - b);
    const out: (number | null)[] = [];
    for (const each of keep) {
      const last = out.at(-1);
      if (typeof last === "number" && each - last > 1) out.push(null);
      out.push(each);
    }
    return out;
  });
</script>

<footer class="pager">
  <span class="range mono">{range}</span>
  <span class="pager-right">
    <span class="per-page">Rows per page</span>
    <MenuButton
      label="Rows per page"
      triggerClass="page-size"
      align="end"
      width={96}
      items={sizes.map((size) => ({
        id: String(size),
        label: String(size),
        current: size === pageSize,
      }))}
      onpick={(id) => {
        const chosen = sizes.find((each) => String(each) === id);
        if (chosen !== undefined) onsize(chosen);
      }}
    >
      {#snippet trigger()}
        <span>{pageSize}</span>
        <IconAngleDown width="10" height="10" aria-hidden="true" />
      {/snippet}
    </MenuButton>
    <nav class="pages" aria-label="Pages">
      <button
        class="page-step"
        aria-label="Previous page"
        disabled={page <= 1}
        onclick={() => onpage(page - 1)}>‹</button
      >
      <span class="wide-pages">
        {#each pagerPages(page, pages) as number, index (index)}
          {#if number === null}
            <span class="gap" aria-hidden="true">…</span>
          {:else}
            <button
              class={["page-number", number === page && "on"]}
              aria-current={number === page ? "page" : undefined}
              aria-label="Page {number}"
              onclick={() => onpage(number)}>{number}</button
            >
          {/if}
        {/each}
      </span>
      <span class="narrow-pages" aria-hidden="true">
        {#each narrowPages as number, index (index)}
          {#if number === null}
            <span class="gap">…</span>
          {:else}
            <button
              class={["page-number", number === page && "on"]}
              tabindex="-1"
              onclick={() => onpage(number)}>{number}</button
            >
          {/if}
        {/each}
      </span>
      <button
        class="page-step"
        aria-label="Next page"
        disabled={page >= pages}
        onclick={() => onpage(page + 1)}>›</button
      >
    </nav>
  </span>
</footer>

<style>
  .pager {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 0 4px;
    border-top: 1px solid var(--border-muted);
    background: var(--bg-base);
    color: var(--text-muted);
    font-size: 12px;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .pager-right {
    display: inline-flex;
    align-items: center;
    gap: 18px;
  }
  .per-page {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .pager :global(.page-size) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 5px;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-mono);
    cursor: pointer;
  }
  .pages,
  .wide-pages,
  .narrow-pages {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .narrow-pages {
    display: none;
  }
  .page-step,
  .page-number {
    min-width: 26px;
    height: 26px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
    cursor: pointer;
  }
  .page-step:hover:not(:disabled),
  .page-number:hover {
    background: var(--overlay-hover);
  }
  .page-step:disabled {
    cursor: default;
    opacity: 0.4;
  }
  .page-number.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 500;
  }
  .gap {
    padding: 0 2px;
  }
  @media (max-width: 999px) {
    .per-page {
      display: none;
    }
    .wide-pages {
      display: none;
    }
    .narrow-pages {
      display: inline-flex;
    }
  }
</style>
