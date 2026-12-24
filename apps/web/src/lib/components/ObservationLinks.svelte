<script lang="ts">
  /**
   * Where an observation leads: the node its worker placed it on, the assets it tested or
   * used (each on the Surface graph when it has a node there), and the goal, the intent and
   * the attempt it came from. `page` is the observation's own page (A19), where an asset is a
   * ruled row with how it was used at its end, and an intent's question, which can run to
   * forty lines, is cut after four: the link opens the whole of it.
   */
  import { shortAttemptId, type TargetObservationDetail } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { nodePlace, recordPlaces } from "../observationsText";
  import type { Place } from "../place";
  import PlaceLink from "./PlaceLink.svelte";
  import RecordSection from "./RecordSection.svelte";

  let {
    app,
    record,
    page = false,
  }: { app: App; record: TargetObservationDetail; page?: boolean } = $props();

  const nodeOf = (node: string): Place =>
    nodePlace(app.viewTargetId, record.row.goalId, node);
  let places = $derived(recordPlaces(app.viewTargetId, record));
</script>

<div class={["facts", { page }]}>
  {#if record.placedOn !== null}
    <RecordSection title="Placed on">
      <p class="mono" data-placed-on>
        <PlaceLink {app} place={nodeOf(record.placedOn)}
          >{record.placedOn}</PlaceLink
        >
      </p>
    </RecordSection>
  {/if}

  {#if record.assets.length > 0}
    <RecordSection title="Assets" count={record.assets.length}>
      <ul class="assets">
        {#each record.assets as asset (`${asset.assetId}:${asset.relation}`)}
          <li>
            <span class="mono"
              >{#if asset.nodePath !== null}<PlaceLink
                  {app}
                  place={nodeOf(asset.nodePath)}>{asset.identity}</PlaceLink
                >{:else}{asset.identity}{/if}</span
            >
            <span class={["relation", asset.relation]}>{asset.relation}</span>
          </li>
        {/each}
      </ul>
    </RecordSection>
  {/if}

  {#if places !== undefined}
    <RecordSection title="Links">
      <dl class="links">
        <dt>Goal</dt>
        <dd>
          <PlaceLink {app} place={places.goal}
            >{record.row.goalTitle ?? record.row.goalId}</PlaceLink
          >
        </dd>
        <dt>Intent</dt>
        <dd class="intent" title={page ? record.intent.question : undefined}>
          <PlaceLink {app} place={places.intent}
            >{record.intent.question}</PlaceLink
          >
        </dd>
        <dt>Attempt</dt>
        <dd class="mono">
          <PlaceLink {app} place={places.attempt}
            >{record.attempt.definitionId ?? "worker"} · {shortAttemptId(
              record.attempt.attemptId,
            )}</PlaceLink
          >
        </dd>
      </dl>
    </RecordSection>
  {/if}
</div>

<style>
  .facts {
    display: flex;
    flex-direction: column;
    gap: 18px;
    min-width: 0;
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 12px;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .relation {
    color: var(--text-faint);
  }
  dl {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--text-muted);
    font-size: 12px;
  }
  dd {
    margin: 0;
  }
  .page {
    gap: 22px;
  }
  .page .assets {
    gap: 0;
  }
  .page .assets li {
    display: flex;
    gap: 12px;
    padding: 6px 0;
    border-bottom: 1px solid var(--border-muted);
  }
  .page .assets li:first-child {
    padding-top: 0;
  }
  .page .assets .mono {
    flex: 1;
    min-width: 0;
  }
  .page .relation {
    flex: none;
    font-size: 12px;
  }
  .page .relation.tested {
    color: var(--text-base);
  }
  .page dl {
    grid-template-columns: 60px minmax(0, 1fr);
    gap: 8px 12px;
    font-size: 12px;
  }
  .page .intent {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
  }
</style>
