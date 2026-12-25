<script lang="ts">
  /**
   * Needs you (round needsyou, A21): everything that waits for the operator's decision on the
   * open target, across its goals, in the server's order, each decided on the page
   * ({@link NeedsYouItem}). A settled item keeps its place as one quiet line until the
   * operator goes on to another or leaves ({@link NeedsYouState}).
   *
   * Focus is never left on the page: an item settled here hands it to the next headline, and
   * so does one that was settled elsewhere while the operator was in it.
   */
  import { tick, untrack } from "svelte";

  import type { App } from "../app.svelte";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import IntentDialogs from "../components/IntentDialogs.svelte";
  import NeedsYouItem from "../components/NeedsYouItem.svelte";
  import PageFrame from "../components/PageFrame.svelte";
  import PlaceLink from "../components/PlaceLink.svelte";
  import RunDialog from "../components/RunDialog.svelte";
  import { ticking } from "../ticking.svelte";

  let { app }: { app: App } = $props();

  let needsYou = $derived(app.needsYou);
  let waiting = $derived(needsYou.waiting ?? 0);
  /** The last read failed and nothing it could stand on is left: never the empty page. */
  let unread = $derived(
    needsYou.readState === "failed" ||
      (needsYou.detail !== "" && waiting === 0),
  );
  const clock = ticking(() => true, 30_000);

  let list = $state<HTMLOListElement>();
  let pageTitle = $state<HTMLElement>();

  /**
   * Focus on the headline of the item `key` while it waits, else on the next one that does,
   * else the one before it, else the page's.
   */
  const focusOnFrom = (key: string): void => {
    const all = [
      ...(list?.querySelectorAll<HTMLElement>("li[data-item]") ?? []),
    ];
    const at = all.findIndex((each) => each.dataset["item"] === key);
    const waits = (each: HTMLElement): boolean =>
      each.dataset["settled"] === undefined;
    const next =
      all.slice(Math.max(at, 0)).find(waits) ??
      all.slice(0, Math.max(at, 0)).findLast(waits);
    const target = next?.querySelector<HTMLElement>("h2") ?? pageTitle;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  };

  $effect(() => {
    const key = needsYou.settledHere;
    if (key === "") return;
    void tick().then(() => {
      if (needsYou.settledHere !== key) return;
      needsYou.settledHere = "";
      focusOnFrom(key);
    });
  });

  // Before the rows are drawn again: which of them the operator is in.
  $effect.pre(() => {
    void needsYou.rows;
    const at = untrack(() => list)?.contains(document.activeElement)
      ? document.activeElement?.closest<HTMLElement>("li[data-item]")
      : undefined;
    const key = at?.dataset["item"];
    if (key === undefined) return;
    void tick().then(() => {
      // While the server has a decision its button is disabled, which drops the focus: the
      // item gives it back, or hands it on, once the answer is there.
      if (document.activeElement === document.body && !needsYou.busy.has(key))
        focusOnFrom(key);
    });
  });
</script>

{#snippet retry()}
  <Button size="sm" onclick={() => void needsYou.load(app.viewTargetId)}
    >Try again</Button
  >
{/snippet}

<PageFrame title="Needs you" centered={app.drawerHidden}>
  {#snippet heading()}
    <h1 bind:this={pageTitle} tabindex="-1">Needs you</h1>
    <p class="about">
      What waits for your decision on this target, across all its goals. An item
      leaves the list when it is settled.
    </p>
  {/snippet}
  {#snippet body()}
    <div class="page">
      {#if needsYou.detail !== "" && !unread}
        <div class="stale">
          <Banner tone="danger"
            >The list could not be read again, so it may be out of date. {needsYou.detail}</Banner
          >
          {@render retry()}
        </div>
      {/if}
      {#if needsYou.rows.length > 0}
        {#if waiting > 0}
          <p class="count">
            <span class="n">{waiting} waiting</span>
            <span>Agents that are waiting first, then the longest wait</span>
          </p>
        {/if}
        <ol bind:this={list}>
          {#each needsYou.rows as row (row.item.key)}
            <NeedsYouItem {app} {row} now={clock.now} />
          {/each}
        </ol>
      {/if}
      {#if unread}
        <div class="centre" role="alert">
          <h2>Needs you could not be read</h2>
          <p>Something may still need you.</p>
          {#if needsYou.detail !== ""}<p>{needsYou.detail}</p>{/if}
          {@render retry()}
        </div>
      {:else if needsYou.readState !== "ready"}
        <div class="skeleton" role="status">
          <span class="visually-hidden">Reading what waits for you…</span>
          {#each [0, 1, 2] as each (each)}
            <div class="ghost" aria-hidden="true">
              <span class="bar chip"></span>
              <span class="bar"></span>
              <span class="bar short"></span>
            </div>
          {/each}
        </div>
      {:else if waiting === 0}
        <div class={["centre", { under: needsYou.rows.length > 0 }]}>
          <h2>Nothing needs you</h2>
          {#if needsYou.runningWorkers > 0}
            <p>
              <PlaceLink
                {app}
                place={{
                  kind: "section",
                  targetId: app.viewTargetId,
                  section: "agent-sessions",
                }}
                >{needsYou.runningWorkers === 1
                  ? "1 worker"
                  : `${String(needsYou.runningWorkers)} workers`} running</PlaceLink
              >
            </p>
          {/if}
        </div>
      {/if}
    </div>
  {/snippet}
</PageFrame>

<!-- Run and Resume of an item open the goal page's own dialogs. -->
<RunDialog {app} />
<IntentDialogs {app} />

<style>
  .page {
    max-width: 1128px;
  }
  h1:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 3px;
  }
  .about {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
    text-wrap: pretty;
  }
  .stale {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 16px;
  }
  .count {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
    margin: 0;
    padding-bottom: 10px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .n {
    color: var(--text-base);
    font: 500 12px/16px var(--font-mono);
  }
  ol {
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border-base);
    list-style: none;
  }
  .centre {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 120px 0 140px;
    text-align: center;
  }
  .centre.under {
    padding: 56px 0;
  }
  .centre h2 {
    margin: 0;
    font: 600 15px/22px var(--font-sans);
  }
  .centre p {
    max-width: 420px;
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  .skeleton {
    border-top: 1px solid var(--border-base);
  }
  .ghost {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 12px 22px;
    border-bottom: 1px solid var(--border-base);
  }
  .bar {
    width: min(560px, 80%);
    height: 12px;
    border-radius: 3px;
    background: var(--bg-layer-02);
  }
  .bar.chip {
    width: 96px;
    height: 16px;
  }
  .bar.short {
    width: min(320px, 50%);
  }
</style>
