<script lang="ts">
  /**
   * A positive's triage: bit's own card with Re-triage, Mark valid and Dismiss… while it is
   * pending or being checked; otherwise where it stands and who decided, in the intent page's
   * words. A valid one whose result was dismissed over a request it cites says so.
   *
   * On the observation's own page (`page`, A19) the card leaves out the claim, the result and
   * the requests, which are already there, and a decided one is a box of its own.
   */
  import {
    TRIAGE_CAUSE_LABELS,
    type ObservationTriageState,
    type TargetObservationDetail,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import {
    contestedLine,
    plainRequestId,
    requestLabel,
    triageLine,
  } from "../observationsText";
  import RecordSection from "./RecordSection.svelte";
  import TriagePendingCard from "./TriagePendingCard.svelte";

  let {
    app,
    record,
    triage,
    page = false,
  }: {
    app: App;
    record: TargetObservationDetail;
    triage: ObservationTriageState;
    page?: boolean;
  } = $props();

  let waiting = $derived(
    triage.status === "pending" || triage.status === "checking"
      ? record.triage
      : undefined,
  );

  /** "Triager", "You", or "not decided yet". */
  const decider = (decidedBy: string | null): string =>
    decidedBy === "operator"
      ? "You"
      : decidedBy === null
        ? "not decided yet"
        : "Triager";
</script>

<div class={{ page }}>
  <RecordSection title="Triage" data-triage-box={triage.status}>
    {#if waiting !== undefined}
      <TriagePendingCard
        {app}
        triage={waiting}
        workerRunning={record.attempt.running}
        lean={page}
      />
    {:else}
      <div class="decided">
        <p
          class={["word", triage.status]}
          data-triage-word={triageLine(triage)}
        >
          {triageLine(triage)}
        </p>
        <dl>
          {#if triage.cause !== null}
            <dt>Cause</dt>
            <dd>{TRIAGE_CAUSE_LABELS[triage.cause]}</dd>
          {/if}
          <dt>Decided by</dt>
          <dd>{decider(triage.decidedBy)}</dd>
        </dl>
      </div>
    {/if}
    {#if triage.contested !== undefined}
      <p class="warning" data-contested>
        {contestedLine(triage.contested, page ? plainRequestId : requestLabel)}
      </p>
    {/if}
  </RecordSection>
</div>

<style>
  .decided {
    display: flex;
    flex-direction: column;
    gap: 8px;
    font: 400 13px/20px var(--font-sans);
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .word {
    font-weight: 500;
  }
  .word.valid {
    color: var(--state-fg-success);
  }
  .word.dismissed {
    color: var(--text-faint);
    font-weight: 400;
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
    overflow-wrap: anywhere;
  }
  .warning {
    color: var(--state-fg-warning);
    font: 400 12px/20px var(--font-sans);
  }
  .page .decided {
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .page dl {
    grid-template-columns: 84px minmax(0, 1fr);
    font-size: 12px;
    line-height: 18px;
  }
  .page .warning {
    padding: 8px 10px;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-md);
    background: var(--state-bg-warning);
    line-height: 18px;
  }
</style>
