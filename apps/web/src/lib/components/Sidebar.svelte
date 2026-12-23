<script lang="ts">
  /**
   * Level 2 navigation: the rail inside an open target.
   *
   * Everything in it is scoped to that one target — nothing here is global. It carries no
   * target name: the first crumb says which target this is, once. It hides rather than
   * collapsing to icons, and while it is hidden the crumb bar grows a section crumb that
   * does this rail's job (see `TitleBar`).
   *
   * Scope's count is a dashed badge (round estate): the assets no scope entry covers, which
   * wait for a decision and are not an error, so it takes no colour.
   *
   * Only Findings and Blockers may show an attention state, and only Blockers is in colour.
   * If everything can demand attention, nothing does. The one other voice is Agent sessions'
   * (A7 E6): its count is the sessions waiting on the operator, in the warning colour with a
   * dot, and otherwise a quiet count of active ones — so it never shouts while agents are
   * merely running.
   */
  import { IconCog, IconHelp } from "../icons";
  import { navGlyphs } from "../navGlyphs";
  import { navGroups } from "../mock";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();
  /**
   * The item the rail marks: the section. An attempt's transcript page (bug-forge C1) is a
   * goal's work and is reached with the rail on Goals, so Goals is marked there too.
   */
  let highlighted = $derived(app.navItem);
</script>

<nav class="sidebar" aria-label="Target navigation">
  <div class="groups">
    {#each navGroups as group (group.label)}
      <span class="group-label">{group.label}</span>
      {#each group.items as item (item.id)}
        {@const Glyph = navGlyphs[item.icon]}
        {@const count = app.navCount(item.id)}
        {@const waiting = app.navWaiting(item.id)}
        {@const uncovered = app.navUncovered(item.id)}
        <button
          class={["item", highlighted === item.id && "active"]}
          data-item={item.id}
          aria-current={highlighted === item.id ? "page" : undefined}
          aria-label={waiting
            ? `${item.label}, ${String(count)} waiting on you`
            : uncovered
              ? `${item.label}, ${String(count)} not covered`
              : undefined}
          title={waiting
            ? `${String(count)} waiting for you`
            : uncovered
              ? `${String(count)} ${count === 1 ? "asset" : "assets"} not covered by any scope entry`
              : undefined}
          onclick={() => app.toSection(item.id)}
        >
          <span class="glyph">
            {#if Glyph}<Glyph width="15" height="15" />{/if}
          </span>
          <span class="item-label">{item.label}</span>
          {#if waiting}<span class="dot" aria-hidden="true"></span>{/if}
          {#if count !== undefined}
            <span
              class={[
                "count",
                item.attention && "attention",
                waiting && "waiting",
                uncovered && "uncovered",
              ]}>{count}</span
            >
          {/if}
        </button>
      {/each}
    {/each}
  </div>

  <!-- Two icon buttons, right-aligned (A9/A11 rail): the rail's own items keep the labels. -->
  <footer class="foot">
    <button
      class={["foot-btn", app.navItem === "settings" && "active"]}
      aria-label="Settings"
      title="Settings"
      aria-current={app.navItem === "settings" ? "page" : undefined}
      onclick={() => app.toSettings()}
    >
      <IconCog width="15" height="15" />
    </button>
    <button class="foot-btn" aria-label="Help" title="Help">
      <IconHelp width="15" height="15" />
    </button>
  </footer>
</nav>

<style>
  .sidebar {
    display: flex;
    flex: none;
    flex-direction: column;
    width: var(--rail-w);
    min-height: 0;
    border-right: 1px solid var(--border-base);
    background: var(--bg-deep);
  }

  .groups {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    overflow: auto;
    padding: 16px 8px 12px;
  }
  .group-label {
    padding: 20px 8px 4px;
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .group-label:first-child {
    padding-top: 6px;
  }

  .item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 8px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
    text-align: left;
    cursor: pointer;
    transition: background var(--dur-hover) ease-out;
  }
  .item:hover {
    background: var(--overlay-hover);
  }
  .item.active {
    background: var(--bg-layer-01);
    color: var(--text-base);
    font-weight: 500;
  }
  .glyph {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    color: var(--icon-muted);
  }
  .item.active .glyph {
    color: var(--icon-base);
  }
  .item-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .count {
    flex: none;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  /* Findings reads one step louder; Blockers is the one place colour is spent. */
  .count.attention {
    color: var(--text-base);
  }
  [data-item="blockers"] .glyph,
  [data-item="blockers"] .count {
    color: var(--state-fg-warning);
  }
  /* Sessions waiting on the operator (A7 E6): the warning colour, and a dot, so colour is
     never the only cue. The selected row keeps it. */
  .count.waiting {
    color: var(--state-fg-warning);
  }
  /* Scope's "not covered" (round estate): the dashed outline the Surface graph draws that
     state with, and no colour — an asset nothing covers waits for a decision; it is not an
     error. */
  .count.uncovered {
    padding: 0 5px;
    border: 1px dashed var(--border-strong);
    border-radius: 8px;
    color: var(--text-base);
    font-size: 11px;
  }
  .dot {
    flex: none;
    margin-right: -4px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--state-fg-warning);
  }

  .foot {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: flex-end;
    gap: 2px;
    box-sizing: border-box;
    height: 41px;
    padding: 0 8px;
    border-top: 1px solid var(--border-muted);
  }
  .foot-btn {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
    transition: background var(--dur-hover) ease-out;
  }
  .foot-btn:hover {
    background: var(--overlay-hover);
  }
  .foot-btn.active {
    background: var(--bg-layer-01);
    color: var(--icon-base);
  }
</style>
