<script lang="ts">
  /**
   * What an intent's kind carries, in its pane (findings loop F5, A9b K2–K4, K8).
   *
   * - A **finding** intent opens with what makes it one: the claim to confirm, then its
   *   markers — present, absent, negative control — exactly as the planner declared them,
   *   visible before any worker runs. Each reads *Not checked yet* until an attempt reports
   *   it, and then says what that attempt saw. Markers are fixed at creation: nothing here
   *   edits them. Under them, the exploration intents it builds on, with the observations
   *   they hold.
   * - A **fact check** quotes the statement it checks, word for word.
   * - An **exploration** intent a finding intent built on says so, so the lead is visibly
   *   taken up.
   *
   * It draws nothing for an exploration intent nothing builds on — the quiet default.
   */
  import {
    MARKER_KIND_LABELS,
    isIntentCompleted,
    markerResultLabel,
    type IntentView,
  } from "@bit/contracts";

  import { intentKindOf, intentStatusLabel } from "../goalFormat";

  let {
    intent,
    onopen,
  }: {
    intent: IntentView;
    /** Jumps to another intent's row: a linked intent, or a finding intent built on this. */
    onopen?: ((intentId: string) => void) | undefined;
  } = $props();

  let kind = $derived(intentKindOf(intent));
  let markers = $derived(intent.markers ?? []);
  let linked = $derived(intent.linkedIntents ?? []);
  let usedBy = $derived(intent.usedBy ?? []);
  /** Whether any worker of the intent is running: a marker then waits on it. */
  let running = $derived(
    intent.attemptList.some((attempt) => attempt.status === "running"),
  );
  /** Whether the intent has reached an outcome: its workers are done. */
  let settled = $derived(isIntentCompleted(intent.status));
  /** The attempt whose marker results are shown, when one has reported them. */
  let reportedBy = $derived(
    markers.find((marker) => marker.attemptNumber !== undefined)?.attemptNumber,
  );
  const OUTCOME_GLYPH = { positive: "+", negative: "−", inconclusive: "?" };
</script>

{#if kind === "finding"}
  <section class="block kind" data-kind="finding">
    <h3>Claim to confirm</h3>
    <p class="claim">{intent.question}</p>
    <p class="quiet">
      A finding intent confirms or fails to confirm this claim; it does not
      answer a question.
    </p>

    <h3>
      Markers
      <span class="note"
        >declared by the planner before any worker ran · fixed once created{reportedBy ===
        undefined
          ? ""
          : ` · results from attempt ${String(reportedBy)}`}</span
      >
    </h3>
    <ol class="markers">
      {#each markers as marker (marker.id)}
        <li
          class="marker"
          data-marker={marker.id}
          data-marker-kind={marker.kind}
        >
          <span class="marker-kind"
            >{MARKER_KIND_LABELS[marker.kind]}
            <span class="mono faint">{marker.id}</span></span
          >
          <span class="declared">
            <span class="faint">Declared:</span>
            {marker.text}
          </span>
          {#if marker.result === undefined}
            <!-- Before any worker, and while one runs: not checked yet. Once the intent is
                 settled, a marker no attempt reported is said to be that, not unchecked. -->
            <span class="result unchecked" data-marker-result="none"
              >{settled
                ? "No worker reported it"
                : `Not checked yet${running ? " · a worker is running" : ""}`}</span
            >
          {:else}
            <span
              class={["result", marker.result]}
              data-marker-result={marker.result}
            >
              <strong>{markerResultLabel(marker.kind, marker.result)}</strong
              >{#if marker.note !== undefined}: {marker.note}{/if}
            </span>
          {/if}
        </li>
      {/each}
    </ol>

    {#if linked.length > 0}
      <h3>
        Built on
        <span class="note"
          >linked exploration intents · chosen by the planner</span
        >
      </h3>
      <ol class="links">
        {#each linked as each (each.intentId)}
          <li class="link" data-linked-intent={each.intentId}>
            <div class="link-head">
              <span class="claim">{each.question}</span>
              <span class="faint">{intentStatusLabel(each.status)}</span>
              {#if onopen !== undefined}
                <button
                  type="button"
                  class="open-intent"
                  onclick={() => onopen(each.intentId)}>Open intent</button
                >
              {/if}
            </div>
            {#if each.observations.length === 0}
              <p class="quiet">No observation recorded under it.</p>
            {:else}
              <ul class="link-observations">
                {#each each.observations as observation (observation.observationId)}
                  <li>
                    <span class="mono faint">{observation.observationId}</span>
                    <span class="glyph" title={observation.outcome}
                      >{OUTCOME_GLYPH[observation.outcome]}</span
                    >
                    <span>{observation.line}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
  </section>
{:else if kind === "fact_check" && intent.statement !== undefined}
  <section class="block kind" data-kind="fact_check">
    <h3>Statement checked</h3>
    <p class="claim">{intent.statement}</p>
    <p class="quiet">
      A fact check confirms this statement or leaves it as it stood. A confirmed
      statement is told to no agent until it is saved as a fact and you approve
      it.
    </p>
  </section>
{:else if kind === "verification"}
  <section class="block kind" data-kind="verification">
    <h3>Verification</h3>
    <p class="quiet">
      Re-runs a claim and reports whether it reproduces. A failed reproduction
      is never read as fixed.
    </p>
  </section>
{/if}

{#if usedBy.length > 0}
  <section class="block kind" data-used-by>
    <h3>Used by</h3>
    <p class="quiet">
      {usedBy.length === 1
        ? "A finding intent builds"
        : "Finding intents build"}
      on this intent's observations:
      {#each usedBy as intentId, index (intentId)}{index === 0
          ? " "
          : ", "}{#if onopen !== undefined}<button
            type="button"
            class="open-intent mono"
            onclick={() => onopen(intentId)}>→ {intentId}</button
          >{:else}<span class="mono">→ {intentId}</span>{/if}{/each}
    </p>
  </section>
{/if}

<style>
  .kind {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  h3 {
    margin: 0;
    padding: 10px 0 4px;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .note {
    margin-left: 6px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    letter-spacing: 0;
    text-transform: none;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  ol,
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .quiet {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .claim {
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .markers {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  /* Kind · what was declared · what was seen: three columns, stacking when narrow. */
  .marker {
    display: grid;
    grid-template-columns: 132px minmax(0, 1fr) minmax(0, 1fr);
    gap: 4px 12px;
    align-items: baseline;
    padding: 8px 12px;
    border-top: 1px solid var(--border-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .marker:first-child {
    border-top: 0;
  }
  .marker-kind {
    color: var(--text-base);
    font-weight: 500;
  }
  .declared,
  .result {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .result.unchecked {
    color: var(--text-faint);
  }
  .result strong {
    color: var(--text-base);
    font-weight: 500;
  }
  .result.not_checked strong {
    color: var(--text-faint);
  }
  @container (max-width: 640px) {
    .marker {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .links {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .link-head {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    align-items: baseline;
  }
  .link-observations {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-left: 12px;
  }
  .link-observations li {
    display: flex;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
    font: 400 12px/18px var(--font-sans);
  }
  .glyph {
    flex: none;
    width: 10px;
    color: var(--icon-muted);
    text-align: center;
  }
  .open-intent {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .open-intent:hover {
    color: var(--text-base);
  }
</style>
