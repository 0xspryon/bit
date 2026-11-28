<script lang="ts">
  /**
   * One goal (A9): a tab bar under the title bar's goal crumb, and a tab for each kind of
   * work — Overview, Chat, Planner, Intents, Briefing and Settings — each its own URL
   * (`lib/place.ts`: `/t/<id>/goals/<goalId>/<tab>`, Overview the short path).
   *
   * **The header is the title bar's**, not this page's: the goal crumb (the switcher, H1d),
   * the tab's crumb, and the status chip of a goal that is no longer running. The page itself
   * starts with the tabs; the full title is at the top of Overview.
   *
   * **The tabs carry their own signals** (H1's notes): a warning dot on Chat while the goal
   * needs the operator — the server's one attention derivation — a dot on Planner while
   * this process drives a round on it, and the intent count on Intents.
   *
   * Chat, Planner, Intents and Briefing mount the components the single-page goal screen
   * had, unchanged: they are redesigned in later slices, and nothing they did regresses by
   * moving behind a tab. The Planner tab is {@link PlannerTab} (goal-loop slice 4a): the
   * rounds, each round's chain as a stepper, and each stage's transcript, drafts and briefing.
   */
  import { goalIsOpen } from "@bit/contracts";

  import Button from "../components/Button.svelte";
  import GoalAgentChat from "../components/GoalAgentChat.svelte";
  import GoalBriefingPanel from "../components/GoalBriefingPanel.svelte";
  import GoalOverview from "../components/GoalOverview.svelte";
  import GoalSettingsTab from "../components/GoalSettingsTab.svelte";
  import IntentList from "../components/IntentList.svelte";
  import PlannerTab from "../components/PlannerTab.svelte";
  import { IconPlus } from "../icons";
  import { attentionLine } from "../goalFormat";
  import { GOAL_TABS, pathOf, type GoalTab } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let goal = $derived(app.openGoalView);
  let tab = $derived(app.openGoalTab);

  const LABELS: Record<GoalTab, string> = {
    overview: "Overview",
    chat: "Chat",
    planner: "Planner",
    intents: "Intents",
    briefing: "Briefing",
    settings: "Settings",
  };

  let running = $derived(goal?.status === "running");
  let attention = $derived(goal?.attention.needed === true);
  let planning = $derived(running && app.openGoalRunningRound !== undefined);
  let intentCount = $derived(goal?.counts.intents ?? 0);

  const placeFor = (to: GoalTab) => ({
    kind: "goal" as const,
    targetId: app.viewTargetId,
    goalId: app.openGoalId,
    tab: to,
  });

  /** Arrow keys move along the tabs, as a tablist does; the URL follows the selection. */
  function onkeydown(event: KeyboardEvent): void {
    const at = GOAL_TABS.indexOf(tab);
    const to =
      event.key === "ArrowRight"
        ? GOAL_TABS[(at + 1) % GOAL_TABS.length]
        : event.key === "ArrowLeft"
          ? GOAL_TABS[(at - 1 + GOAL_TABS.length) % GOAL_TABS.length]
          : event.key === "Home"
            ? GOAL_TABS[0]
            : event.key === "End"
              ? GOAL_TABS.at(-1)
              : undefined;
    if (to === undefined) return;
    event.preventDefault();
    app.showGoalTab(to);
    queueMicrotask(() => document.getElementById(`goal-tab-${to}`)?.focus());
  }
</script>

<div class="goal-page">
  {#if goal === undefined}
    <p class="quiet" role="status">
      This goal is not in the open target's list. It may belong to another
      target, or the list has not been read yet.
    </p>
  {:else}
    <nav class="tabs" aria-label="Goal">
      <div role="tablist" aria-label="Goal" tabindex="-1" {onkeydown}>
        {#each GOAL_TABS as each (each)}
          {@const selected = each === tab}
          <a
            id="goal-tab-{each}"
            role="tab"
            class={["tab", selected && "selected"]}
            href={pathOf(placeFor(each))}
            aria-selected={selected}
            aria-controls="goal-panel"
            tabindex={selected ? 0 : -1}
            onclick={(event) => {
              if (!routedInApp(event)) return;
              event.preventDefault();
              app.showGoalTab(each);
            }}
          >
            {LABELS[each]}
            {#if each === "chat" && attention}
              <span
                class="dot warning"
                title={goal === undefined ? "" : attentionLine(goal)}
                aria-label={goal === undefined
                  ? "needs your attention"
                  : attentionLine(goal).toLowerCase()}
              ></span>
            {:else if each === "planner" && planning}
              <span
                class="dot running"
                title="A planner round is running"
                aria-label="a round is running"
              ></span>
            {:else if each === "intents" && intentCount > 0}
              <span class="count" aria-label="{intentCount} intents"
                >{intentCount}</span
              >
            {/if}
          </a>
        {/each}
      </div>
    </nav>

    <div
      id="goal-panel"
      class={[
        "panel",
        tab === "settings" && "settings",
        tab === "planner" && "flush",
        tab === "chat" && "chat",
      ]}
      role="tabpanel"
      aria-labelledby="goal-tab-{tab}"
    >
      {#if tab === "overview"}
        <GoalOverview {app} />
      {:else if tab === "chat"}
        <!-- The chat fills the tab; its transcript scrolls under the composer (H2c). -->
        <div class="narrow chat-column"><GoalAgentChat {app} /></div>
      {:else if tab === "planner"}
        <PlannerTab {app} />
      {:else if tab === "intents"}
        <div class="narrow stack">
          <!-- Running and paused alike (bug-forge 5): an intent added while paused waits for Start or Resume. -->
          {#if goalIsOpen(goal.status)}
            <div class="intent-actions">
              <Button
                variant="primary"
                size="sm"
                onclick={() => app.openIntentForm()}
              >
                <IconPlus width="12" height="12" />
                New intent
              </Button>
            </div>
          {/if}
          <IntentList {app} />
        </div>
      {:else if tab === "briefing"}
        <div class="narrow"><GoalBriefingPanel {app} /></div>
      {:else}
        <GoalSettingsTab {app} />
      {/if}
    </div>
  {/if}
</div>

<style>
  .goal-page {
    --edge: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .quiet {
    margin: 24px var(--edge);
    font-size: 13px;
    color: var(--text-faint);
  }
  .tabs {
    flex: none;
    padding: 0 var(--edge);
    border-bottom: 1px solid var(--border-muted);
  }
  [role="tablist"] {
    display: flex;
    gap: 4px;
    outline: none;
  }
  .tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 46px;
    padding: 0 10px;
    color: var(--text-muted);
    font: 500 13px/18px var(--font-sans);
    text-decoration: none;
  }
  .tab:hover {
    color: var(--text-base);
  }
  .tab.selected {
    color: var(--text-base);
    font-weight: 600;
  }
  .tab.selected::after {
    content: "";
    position: absolute;
    right: 10px;
    bottom: -1px;
    left: 10px;
    height: 2px;
    border-radius: 1px;
    background: var(--text-base);
  }
  .tab:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -4px;
    border-radius: 6px;
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }
  .dot.warning {
    background: var(--state-fg-warning);
  }
  .dot.running {
    background: var(--running-fg);
    animation: as-pulse 1.6s ease-in-out infinite;
  }
  @keyframes as-pulse {
    0%,
    100% {
      box-shadow: 0 0 0 0 var(--overlay-pressed);
    }
    50% {
      box-shadow: 0 0 0 4px var(--overlay-pressed);
    }
  }
  .count {
    color: var(--text-faint);
    font: 400 11px/1 var(--font-mono);
  }
  .panel {
    flex: 1;
    min-height: 0;
    padding: 24px var(--edge) 32px;
    overflow: auto;
  }
  .panel.settings {
    padding-bottom: 0;
  }
  /* The Planner tab is the whole body: its round list runs full height (A9 H3). */
  .panel.flush {
    display: flex;
    padding: 0;
    overflow: hidden;
  }
  .narrow {
    max-width: 760px;
  }
  /* The Chat tab (slice 6a): its own scroller, the composer floating at its foot. */
  .panel.chat {
    display: flex;
    flex-direction: column;
    padding-top: 12px;
    padding-bottom: 16px;
    overflow: hidden;
  }
  .chat-column {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    width: 100%;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .intent-actions {
    display: flex;
    justify-content: flex-end;
  }
</style>
