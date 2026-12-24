<script lang="ts">
  /**
   * What an intent is, on its own page (A20): where it came from, the surface nodes it is
   * about, the open question it answers or the statement it checks, the finding its report
   * became, and the finding intents that build on it. Only the lines it has.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { intentKindOf } from "../goalFormat";
  import { intentPlace } from "../intentActs.svelte";
  import {
    generatedIn,
    observationLabel,
    openQuestion,
    promotionNote,
  } from "../intentText";
  import { nodePlace } from "../observationsText";
  import PlaceLink from "./PlaceLink.svelte";

  let { app, intent }: { app: App; intent: IntentView } = $props();

  let kind = $derived(intentKindOf(intent));
  let note = $derived(promotionNote(intent));
  let answers = $derived(openQuestion(intent, app.goalObservations));
  let usedBy = $derived(intent.usedBy ?? []);
  /** The findings its accepted reports were stored as, each once. */
  let findings = $derived([
    ...new Set(
      (intent.reports ?? []).flatMap((report) =>
        report.findingId === null ? [] : [report.findingId],
      ),
    ),
  ]);
</script>

{#snippet node(path: string)}
  <PlaceLink {app} place={nodePlace(app.viewTargetId, app.openGoalId, path)}
    >{path}</PlaceLink
  >
{/snippet}

<dl>
  <dt>Generated in</dt>
  <dd class="mono">{generatedIn(intent, app.planRounds)}</dd>
  {#if note !== ""}
    <dt>Note</dt>
    <dd>{note}</dd>
  {/if}
  {#if kind !== "finding" && kind !== "fact_check"}
    <dt>Anchored to</dt>
    {#if intent.anchoredTo.length === 0}
      <dd>top-level direction</dd>
    {:else}
      <dd class="mono ids" data-anchors>
        {#each [...new Set(intent.anchoredTo)] as observationId (observationId)}
          <PlaceLink
            {app}
            place={{
              kind: "observation",
              targetId: app.viewTargetId,
              observationId,
            }}>{observationLabel(observationId)}</PlaceLink
          >
        {/each}
      </dd>
    {/if}
  {/if}
  {#if intent.nodes.length > 0}
    <dt>
      {intent.nodes.length === 1 ? "Surface graph node" : "Surface graph nodes"}
    </dt>
    {#each intent.nodes as path (path)}
      <dd class="mono" data-intent-node>{@render node(path)}</dd>
    {/each}
  {/if}
  {#if answers !== undefined}
    <dt>Open question it answers</dt>
    <dd data-intent-question>
      {answers.text}
      {#if answers.about !== undefined}
        <span class="quiet">about</span>
        <span class="mono">{@render node(answers.about)}</span>
      {/if}
    </dd>
  {/if}
  {#if kind === "fact_check" && intent.statement !== undefined}
    <dt>Statement checked</dt>
    <dd data-statement>{intent.statement}</dd>
    <dd class="quiet">
      A confirmed statement is told to no agent until it is saved as a fact and
      you approve it.
    </dd>
  {:else if kind === "verification"}
    <dt>Verification</dt>
    <dd class="quiet">
      Re-runs a claim and reports whether it reproduces. A failed reproduction
      is never read as fixed.
    </dd>
  {/if}
  {#if findings.length > 0}
    <dt>{findings.length === 1 ? "Finding" : "Findings"}</dt>
    {#each findings as findingId (findingId)}
      <dd class="mono" data-finding>
        <PlaceLink
          {app}
          place={{ kind: "finding", targetId: app.viewTargetId, findingId }}
          >→ {findingId}</PlaceLink
        >
      </dd>
    {/each}
  {/if}
  {#if usedBy.length > 0}
    <dt>Used by</dt>
    <dd>
      {usedBy.length === 1
        ? "A finding intent builds"
        : "Finding intents build"} on this intent's observations:
    </dd>
    {#each usedBy as intentId (intentId)}
      <dd class="mono" data-used-by>
        <PlaceLink {app} place={intentPlace(app, intentId)}
          >→ {intentId}</PlaceLink
        >
      </dd>
    {/each}
  {/if}
</dl>

<style>
  dl {
    margin: 0;
    overflow-wrap: anywhere;
  }
  dt {
    margin-top: 10px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  dt:first-child {
    margin-top: 0;
  }
  dd {
    margin: 2px 0 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  .mono {
    font: 400 12px/20px var(--font-mono);
    text-wrap: wrap;
  }
  .ids {
    display: flex;
    flex-wrap: wrap;
    gap: 0 10px;
  }
  .quiet {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
</style>
