<script lang="ts">
  /**
   * An intent's workers, one after another: the suggestion and the skills they are handed,
   * then the chain — what each runs on, what it ran on instead when that was planned
   * otherwise, where it came from and what became of it. On the intent's own page (`page`,
   * A20) they stand in the narrow side column, a worker to a block.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { pillParts, suggestionWords, workerFromText } from "../goalFormat";
  import {
    fallbackWhy,
    ranAs,
    thinkingWords,
    workerState,
  } from "../intentText";

  let {
    app,
    intent,
    page = false,
  }: { app: App; intent: IntentView; page?: boolean } = $props();

  /** The intent's own suggestion, as a pill reads (goal port P6). */
  let suggested = $derived(suggestionWords(intent.suggestion, app.harnesses));
</script>

{#snippet inColumn()}
  <ol>
    {#each intent.chain as worker, index (index)}
      {@const ran = ranAs(intent, index, worker.pill, app.harnesses)}
      {@const last = intent.attemptList
        .filter((attempt) => attempt.chainIndex === index)
        .at(-1)}
      {@const parts = pillParts(last?.pill ?? worker.pill, app.harnesses)}
      <li class={["block", intent.chainNext === index && "next"]}>
        <span class="number mono">{index + 1}</span>
        <div class="about">
          <div class="first">
            <strong>{parts.harness}</strong>
            <span class="state">{workerState(intent, index)}</span>
          </div>
          <p class="mono" title={parts.modelId}>
            {[parts.model, thinkingWords(parts)]
              .filter((part) => part !== "")
              .join(" · ")}
          </p>
          {#if worker.definitionId !== "worker"}
            <p class="mono">{worker.definitionId}</p>
          {/if}
          {#if ran?.planned != null}<p>planned: {ran.planned}</p>{/if}
          <p>{workerFromText(worker, intent.suggestion)}</p>
          {#if fallbackWhy(intent, index) !== ""}
            <p data-fallback-why>{fallbackWhy(intent, index)}.</p>
          {/if}
          {#if worker.why}<p>“{worker.why}”</p>{/if}
        </div>
      </li>
    {/each}
  </ol>
{/snippet}

{#if suggested !== null}
  <!-- The intent's own suggestion (goal port P6): what its goal-default worker runs on. -->
  <p class="suggested">
    Suggested for this intent: <span class="mono">{suggested}</span>
    {#if intent.suggestion.instanceId !== null}
      — the goal's default worker runs there.
    {/if}
  </p>
{/if}
{#if intent.workerSkills.length > 0}
  <!-- The worker skills chosen for it (findings loop F3): each of its workers is
       handed these. A plain line of names until the proper design (A9b K2). -->
  <p class="suggested" data-worker-skills>
    Skills: <span class="mono">{intent.workerSkills.join(", ")}</span>
  </p>
{/if}
{#if page}
  {@render inColumn()}
{:else}
  <ol class="workers">
    {#each intent.chain as worker, index (index)}
      {@const ran = ranAs(intent, index, worker.pill, app.harnesses)}
      {@const last = intent.attemptList
        .filter((attempt) => attempt.chainIndex === index)
        .at(-1)}
      {@const parts = pillParts(last?.pill ?? worker.pill, app.harnesses)}
      <li class={["worker", intent.chainNext === index && "next"]}>
        <span class="number mono">{index + 1}</span>
        <span class="harness">
          {parts.harness}
          {#if worker.definitionId !== "worker"}
            <!-- A custom worker definition it runs as (slice 5b); bit's goes unnamed. -->
            <span class="definition mono">{worker.definitionId}</span>
          {/if}
        </span>
        <!-- At tablet width each cell keeps one line and gives way with an
           ellipsis, its whole text on hover (bug-forge C1 fix 1, L6). -->
        <span class="model-cell">
          <span class="model mono" title={parts.modelId}>{parts.model}</span>
          {#if ran?.planned != null}<span
              class="planned"
              title="planned: {ran.planned}">planned: {ran.planned}</span
            >{/if}
        </span>
        <span class="thinking" title={thinkingWords(parts)}
          >{thinkingWords(parts)}</span
        >
        <span class="from-cell"
          ><span class="from">{workerFromText(worker, intent.suggestion)}</span>
          <span class="state">· {workerState(intent, index)}</span
          >{#if fallbackWhy(intent, index) !== ""}<span
              class="why"
              data-fallback-why
            >
              · {fallbackWhy(intent, index)}</span
            >{/if}{#if worker.why}<span class="why">
              · “{worker.why}”</span
            >{/if}</span
        >
      </li>
    {/each}
  </ol>
{/if}

<style>
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
  }
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .suggested {
    margin-bottom: 4px;
  }

  /*
   * Workers: number · harness · model · thinking · where it came from. Where it came from
   * gives way first; the model and thinking keep one line each (L6).
   */
  .worker {
    display: grid;
    /*
     * The last cell keeps a width of its own (F5 review 1, N7). With `minmax(0, 1fr)` the
     * three cells before it took everything at tablet width with the rail open, the last
     * was 0 px wide, and its words — "the goal's default worker · not confirmed" —
     * stuck out of the row: the whole intent table scrolled sideways inside its box, by
     * 33 px for an exploration intent and 42 px for one whose state is longer.
     */
    grid-template-columns:
      20px minmax(0, 124px) minmax(0, 184px) minmax(0, 140px)
      minmax(96px, 1fr);
    align-items: center;
    gap: 12px;
    min-height: 30px;
    border-top: 1px solid var(--border-muted);
  }
  .number {
    color: var(--text-faint);
  }
  .harness {
    color: var(--text-base);
  }
  .definition {
    display: block;
    color: var(--text-muted);
    font-size: 11px;
  }
  .model-cell {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .model {
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .planned {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .thinking {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* It wraps inside its cell rather than being cut: the state is the part that matters. */
  .from-cell {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-faint);
  }
  .worker.next .state {
    color: var(--text-base);
  }
  .why {
    color: var(--text-base);
  }
  .block {
    display: flex;
    gap: 14px;
    padding: 9px 0;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .about {
    flex: 1;
    min-width: 0;
  }
  .first {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0 12px;
  }
  .first strong {
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .block.next .state {
    color: var(--text-base);
  }
</style>
