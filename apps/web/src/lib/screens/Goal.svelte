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
   *
   * An intent's own page (A20) stands in the place of all of it, without the tabs: the title
   * bar's crumbs are its way back.
   */
  import GoalAgentChat from "../components/GoalAgentChat.svelte";
  import GoalBriefingPanel from "../components/GoalBriefingPanel.svelte";
  import GoalOverview from "../components/GoalOverview.svelte";
  import GoalSettingsTab from "../components/GoalSettingsTab.svelte";
  import IntentList from "../components/IntentList.svelte";
  import AttemptTranscript from "./AttemptTranscript.svelte";
  import Intent from "./Intent.svelte";
  import PlannerTab from "../components/PlannerTab.svelte";
  import RunDialog from "../components/RunDialog.svelte";
  import { goalIsOpen } from "@bit/contracts";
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
  /**
   * The Chat tab's dot: what the goal chat is where to answer — approvals, a planner's
   * question, a critical action. A positive waiting for triage (findings loop F4) and a
   * side-quest waiting for you (F8b fix 1) are the Intents tab's: their count is there, in
   * warning.
   */
  let attention = $derived(
    goal?.attention.reasons.some(
      (reason) =>
        reason !== "triage_pending" &&
        reason !== "reports_waiting" &&
        reason !== "side_quests",
    ) === true,
  );
  /** Positives waiting for triage and reports whose review failed (F6b-1): only you move them. */
  let triageWaiting = $derived(
    (goal?.triagePending ?? 0) + (goal?.reportsWaiting ?? 0),
  );
  let waitingTitle = $derived.by(() => {
    const triage = goal?.triagePending ?? 0;
    const reports = goal?.reportsWaiting ?? 0;
    const them = triage + reports === 1 ? "it" : "them";
    const parts = [
      ...(triage > 0
        ? [`${String(triage)} ${triage === 1 ? "positive" : "positives"}`]
        : []),
      ...(reports > 0
        ? [`${String(reports)} ${reports === 1 ? "report" : "reports"}`]
        : []),
    ];
    return reports === 0
      ? `${String(triage)} ${triage === 1 ? "positive is" : "positives are"} waiting for triage: nothing else moves ${them}`
      : `${parts.join(" and ")} waiting for you: nothing else moves ${them}`;
  });
  let sideQuestsWaiting = $derived(goal?.sideQuestsWaiting ?? 0);
  /** An ended goal's side-quest can only be declined (F8b fix 2, RV2-N3). */
  let goalOpen = $derived(goalIsOpen(goal?.status ?? "running"));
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
  {#if app.intentPageOpen}
    {#key app.intentPageId}
      <Intent {app} />
    {/key}
    <RunDialog {app} />
  {:else if goal === undefined}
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
              {#if sideQuestsWaiting > 0}
                <!-- Side-quests the planner proposed (F8b fix 1): only you move them. -->
                <span
                  class="count waiting"
                  title="{sideQuestsWaiting} {sideQuestsWaiting === 1
                    ? 'side-quest is'
                    : 'side-quests are'} waiting for you to {goalOpen
                    ? 'approve or decline'
                    : 'decline: the goal has ended, so nothing is run under it'}"
                  aria-label="{sideQuestsWaiting} side-quest{sideQuestsWaiting ===
                  1
                    ? ''
                    : 's'} waiting for you">{sideQuestsWaiting}</span
                >
              {/if}
              {#if triageWaiting > 0}
                <!-- Waiting for you (A9b K1b): positives only the operator can move. -->
                <span
                  class="count waiting"
                  title={waitingTitle}
                  aria-label="{triageWaiting} waiting for you"
                  >{triageWaiting}</span
                >
              {/if}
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
        tab === "intents" && "intents",
        tab === "briefing" && "briefing",
      ]}
      role="tabpanel"
      aria-labelledby="goal-tab-{tab}"
    >
      {#if tab === "overview"}
        <GoalOverview {app} />
      {:else if tab === "chat"}
        <!-- The chat fills the tab; its transcript scrolls under the composer (H2c). -->
        <div class="chat-column"><GoalAgentChat {app} /></div>
      {:else if tab === "planner"}
        <PlannerTab {app} />
      {:else if tab === "intents"}
        {#if app.transcriptAttemptId !== ""}
          <!-- An attempt's worker transcript, under its goal (bug-forge C3, A12 W1–W4). -->
          <AttemptTranscript {app} />
        {:else}
          <IntentList {app} />
        {/if}
      {:else if tab === "briefing"}
        <GoalBriefingPanel {app} />
      {:else}
        <GoalSettingsTab {app} />
      {/if}
    </div>
    <!-- Run this intent's dialog (bug-forge C2), on whichever tab it was opened from. -->
    <RunDialog {app} />
  {/if}
</div>

<style>
  /* The waiting count beside the Intents tab's total, in warning (A9b K1b). */
  .count.waiting {
    margin-left: 4px;
    color: var(--state-fg-warning);
  }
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
  /* A9 H1's tab bar: 24px apart, 40px tall, the selected tab underlined its own width. */
  .tabs {
    flex: none;
    padding: 6px var(--edge) 0;
    border-bottom: 1px solid var(--border-base);
  }
  [role="tablist"] {
    display: flex;
    align-items: flex-end;
    gap: 24px;
    outline: none;
  }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 40px;
    padding: 0 2px;
    color: var(--text-muted);
    font: 400 13px/16px var(--font-sans);
    text-decoration: none;
  }
  .tab:hover {
    color: var(--text-base);
  }
  .tab.selected {
    color: var(--text-base);
    font-weight: 500;
    box-shadow: inset 0 -2px 0 var(--text-base);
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
    font: 400 11px/16px var(--font-mono);
  }
  .panel {
    flex: 1;
    min-height: 0;
    padding: 20px var(--edge) 32px;
    overflow: auto;
  }
  /* The Intents tab is the panel's full width and height (A9 H4): its footer at the foot. */
  .panel.intents {
    display: flex;
    flex-direction: column;
    padding-bottom: 20px;
    overflow: hidden;
  }
  /* The Briefing tab (A9 H5): its toolbar, then the briefing filling the rest. */
  .panel.briefing {
    display: flex;
    flex-direction: column;
    padding-bottom: 20px;
    overflow: hidden;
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
  /* The Chat tab (A9 H2): the session bar under the tabs, edge to edge, then the thread with
     its own scroller and the composer floating at its foot. */
  .panel.chat {
    display: flex;
    flex-direction: column;
    padding: 0;
    overflow: hidden;
  }
  .chat-column {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    width: 100%;
  }
</style>
