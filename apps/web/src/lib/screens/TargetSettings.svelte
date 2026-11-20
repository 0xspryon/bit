<script lang="ts">
  /**
   * Target settings (A10): what the sidenav footer's Settings button opens, for one target.
   * A settings nav of its own beside the page it shows.
   *
   * Goal defaults (T1), Agents (T2, with each definition's editor, T3) and Briefs (T2b, with
   * each brief's editor, T4). **Quotas is hidden** until the feature it shows arrives
   * (goal-loop slice 7) — hidden, not disabled: a nav entry that leads nowhere is a promise
   * the build cannot keep. General is not designed, so it is left out too.
   */
  import GoalDefaults from "./GoalDefaults.svelte";
  import PromptAgents from "./PromptAgents.svelte";
  import PromptBriefs from "./PromptBriefs.svelte";
  import PromptEditor from "./PromptEditor.svelte";
  import type { App } from "../app.svelte";
  import type { TargetSettingsPage } from "../place";

  let { app }: { app: App } = $props();

  const PAGES: readonly { id: TargetSettingsPage; label: string }[] = [
    { id: "goal-defaults", label: "Goal defaults" },
    { id: "agents", label: "Agents" },
    { id: "briefs", label: "Briefs" },
  ];
</script>

<div class="settings">
  <nav class="settings-nav" aria-label="Target settings">
    <p class="heading">Settings</p>
    <p class="target">
      Target · <span class="mono">{app.selected?.name ?? app.viewTargetId}</span
      >
    </p>
    <ul>
      {#each PAGES as page (page.id)}
        <li>
          <a
            class={["entry", app.targetSettingsPage === page.id && "active"]}
            href={app.targetSettingsHref(page.id)}
            aria-current={app.targetSettingsPage === page.id
              ? "page"
              : undefined}
            onclick={(event) => {
              event.preventDefault();
              app.openTargetSettings(page.id);
            }}>{page.label}</a
          >
        </li>
      {/each}
    </ul>
  </nav>

  <div class="page">
    {#if app.targetSettingsPage === "goal-defaults"}
      <GoalDefaults {app} />
    {:else if app.targetSettingsItem !== ""}
      <PromptEditor {app} />
    {:else if app.targetSettingsPage === "agents"}
      <PromptAgents {app} />
    {:else}
      <PromptBriefs {app} />
    {/if}
  </div>
</div>

<style>
  .settings {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  .settings-nav {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 4px;
    width: 200px;
    padding: 24px 12px;
    box-sizing: border-box;
    border-right: 1px solid var(--border-muted);
  }
  .heading {
    margin: 0 8px;
    color: var(--text-base);
    font: 600 15px/20px var(--font-sans);
  }
  .target {
    margin: 0 8px 12px;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .entry {
    display: block;
    padding: 6px 8px;
    border-radius: 6px;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
    text-decoration: none;
  }
  .entry:hover {
    background: var(--overlay-hover);
  }
  .entry.active {
    background: var(--bg-layer-01);
    color: var(--text-base);
    font-weight: 500;
  }
  .entry:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .page {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
</style>
