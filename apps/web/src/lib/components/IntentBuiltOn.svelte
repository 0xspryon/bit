<script lang="ts">
  /**
   * The exploration intents a finding intent builds on, on its own page (A20): each question
   * a link to that intent's page, with the observations of it that suggested the claim.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { intentStatusLabel } from "../goalFormat";
  import { intentPlace } from "../intentActs.svelte";
  import { observationLabel } from "../intentText";
  import PlaceLink from "./PlaceLink.svelte";

  let { app, intent }: { app: App; intent: IntentView } = $props();
</script>

<ol>
  {#each intent.linkedIntents ?? [] as each (each.intentId)}
    <li data-linked-intent={each.intentId}>
      <!-- A planner's question runs to a dozen lines: cut, whole on its own page. -->
      <p class="question" title={each.question}>
        <PlaceLink {app} place={intentPlace(app, each.intentId)}
          >{each.question}</PlaceLink
        >
      </p>
      <p>{intentStatusLabel(each.status)}</p>
      {#each each.observations as observation (observation.observationId)}
        <div class="observation">
          <span class="mono"
            ><PlaceLink
              {app}
              place={{
                kind: "observation",
                targetId: app.viewTargetId,
                observationId: observation.observationId,
              }}>{observationLabel(observation.observationId)}</PlaceLink
            ></span
          >
          <span>{observation.outcome}</span>
          <p>{observation.line}</p>
        </div>
      {:else}
        <p>No observation recorded under it.</p>
      {/each}
    </li>
  {/each}
</ol>

<style>
  ol {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 14px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
  }
  .question {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
  }
  .observation {
    display: flex;
    gap: 10px;
  }
  .observation p {
    flex: 1;
    min-width: 0;
  }
  .mono {
    flex: none;
    font: 400 12px/18px var(--font-mono);
  }
</style>
