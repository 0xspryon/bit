<script lang="ts">
  /**
   * What the worker concluded: the interpretation, its limitations, and the dimensions it
   * left untested, each with the node it is about on the Surface graph. `page` is the
   * observation's own page (A19), which has room for a larger text and a line per node.
   */
  import type { TargetObservationDetail } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { WORKER_REFUSED, nodePlace } from "../observationsText";
  import PlaceLink from "./PlaceLink.svelte";
  import RecordSection from "./RecordSection.svelte";

  let {
    app,
    record,
    page = false,
  }: { app: App; record: TargetObservationDetail; page?: boolean } = $props();

  let limitations = $derived(record.observation.limitations);
</script>

<div class={["conclusion", { page }]}>
  {#if record.row.workerRefused === true}
    <!-- Its worker's model refused part of the test (round workerfb1). -->
    <p class="refused" data-worker-refused>{WORKER_REFUSED}.</p>
  {/if}
  <RecordSection title="Interpretation">
    <p class="interpretation">{record.observation.interpretation}</p>
  </RecordSection>

  {#if limitations.length > 0}
    <RecordSection title="Limitations">
      {#if limitations.length === 1}
        <p class="muted">{limitations[0]}</p>
      {:else}
        <ul class="muted">
          {#each limitations as limitation, index (index)}
            <li>{limitation}</li>
          {/each}
        </ul>
      {/if}
    </RecordSection>
  {/if}

  {#if record.dimensions.length > 0}
    <RecordSection title="Untested dimensions">
      <ul class="dimensions">
        {#each record.dimensions as dimension (dimension.address)}
          <li>
            {dimension.text}
            {#if dimension.about !== undefined}
              <span class="about"
                ><PlaceLink
                  {app}
                  cls="node-link"
                  place={nodePlace(
                    app.viewTargetId,
                    record.row.goalId,
                    dimension.about,
                  )}>{dimension.about}</PlaceLink
                ></span
              >
            {/if}
          </li>
        {/each}
      </ul>
    </RecordSection>
  {/if}
</div>

<style>
  .conclusion {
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
  ul {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0 0 0 16px;
  }
  .refused {
    color: var(--state-fg-warning);
  }
  .muted {
    color: var(--text-muted);
  }
  .about {
    margin-left: 4px;
    font-family: var(--font-mono);
    font-size: 12px;
  }
  .page {
    gap: 20px;
    text-wrap: pretty;
  }
  .page .interpretation {
    font: 400 14px/22px var(--font-sans);
  }
  .page ul {
    gap: 4px;
    padding-left: 18px;
  }
  .page .dimensions {
    gap: 8px;
  }
  .page .about {
    display: block;
    margin: 2px 0 0;
  }
</style>
