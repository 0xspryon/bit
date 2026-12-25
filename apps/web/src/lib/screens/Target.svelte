<script lang="ts">
  /**
   * Level 2: the full shell inside an open target.
   *
   * Every rail item has a page of its own; this screen picks it by `navItem`.
   *
   * **There is no target header.** Which target this is is the first crumb's job, and the
   * counts it used to show are the rail's: two places counting the same things had already
   * begun to disagree. What the header said that nothing else does — that the target could
   * not be read — is a one-line notice here, shown only when it is true.
   *
   * **No run strip** (bug-forge C2): Run this intent opens its own dialog on the goal page
   * ({@link RunDialog}), and a running attempt's state is its card on the Intents tab.
   *
   * **No foot bar** (bug-forge C1): the "Live · N records" dock the target's event log used to
   * be is gone, as A9 draws none. The live connection is the app's (`App.watchLive`), and each
   * chat says its own connection trouble. An attempt's conversation is its own page,
   * {@link AttemptTranscript}, on the path `/t/<target>/attempts/<attempt>`.
   */
  import Goal from "./Goal.svelte";
  import TargetSettings from "./TargetSettings.svelte";
  import AgentSessions from "./AgentSessions.svelte";
  import Scope from "./Scope.svelte";
  import AutoLoad from "./AutoLoad.svelte";
  import Facts from "./Facts.svelte";
  import Finding from "./Finding.svelte";
  import Findings from "./Findings.svelte";
  import Constraints from "./Constraints.svelte";
  import EventLog from "./EventLog.svelte";
  import Observation from "./Observation.svelte";
  import Observations from "./Observations.svelte";
  import SurfaceGraph from "./SurfaceGraph.svelte";
  import Goals from "./Goals.svelte";
  import NeedsYou from "./NeedsYou.svelte";
  import Sidebar from "../components/Sidebar.svelte";
  import type { App } from "../app.svelte";
  import { setHarnessAsk } from "../harnessAsk";

  let { app }: { app: App } = $props();

  // A model picker on any page of the target asks the harnesses again when it opens (fuq,
  // R1-L1). Read through `app` at ask time, so the context needs no props of its own.
  setHarnessAsk({
    ask: (instance) => app.askHarnesses(instance),
    asking: (instance) => app.askingHarness(instance),
  });
</script>

<div class="level2">
  {#if !app.drawerHidden}<Sidebar {app} />{/if}

  <div class="pane">
    {#if app.viewState === "unavailable" || app.viewState === "unreachable"}
      <!-- The server's own sentence, unedited: the target picker marks the row with the
           same failure, so the two cannot describe it differently. -->
      <p class="notice" role="status">{app.viewDetail}</p>
    {/if}

    {#if app.navItem === "needs-you"}
      <NeedsYou {app} />
    {:else if app.navItem === "settings"}
      <TargetSettings {app} />
    {:else if app.navItem === "goals"}
      {#if app.openGoalId === ""}
        <Goals {app} />
      {:else}
        <Goal {app} />
      {/if}
    {:else if app.navItem === "assets"}
      {#if app.importerOpen}
        <AutoLoad {app} />
      {:else}
        <Scope {app} />
      {/if}
    {:else if app.navItem === "surface"}
      <SurfaceGraph {app} />
    {:else if app.navItem === "facts"}
      <Facts {app} />
    {:else if app.navItem === "constraints"}
      <Constraints {app} />
    {:else if app.navItem === "findings"}
      {#if app.findings.openId === ""}
        <Findings {app} />
      {:else}
        <Finding {app} />
      {/if}
    {:else if app.navItem === "agent-sessions"}
      <AgentSessions {app} />
    {:else if app.navItem === "observations"}
      {#if app.observations.ownPage}
        <Observation {app} />
      {:else}
        <Observations {app} />
      {/if}
    {:else if app.navItem === "events"}
      <EventLog {app} />
    {/if}
  </div>
</div>

<style>
  .level2 {
    display: flex;
    flex: 1;
    min-height: 0;
  }
  /* The header does not scroll and the frame below it owns the scrolling. */
  .pane {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .notice {
    flex: none;
    margin: 0;
    padding: 10px 32px;
    border-bottom: 1px solid var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font-size: 13px;
    line-height: 18px;
  }
</style>
