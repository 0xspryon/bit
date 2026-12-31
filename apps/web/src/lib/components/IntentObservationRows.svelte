<script lang="ts">
  /**
   * An intent's observations on its own page (A20), newest first: each a short row — number,
   * outcome, where its triage stands, the attempt, the claim and the worker's one line — that
   * opens the observation's page, where the rest of it is.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { reasonLabel } from "../goalFormat";
  import { IconAngleRight } from "../icons";
  import { attemptNumber, contestedWhy, observationLabel } from "../intentText";
  import { WORKER_REFUSED } from "../observationsText";
  import { triageWord } from "../triageWords";
  import OutcomePill from "./OutcomePill.svelte";
  import PlaceLink from "./PlaceLink.svelte";

  type Row = App["goalObservations"][number];
  let {
    app,
    intent,
    rows,
  }: { app: App; intent: IntentView; rows: readonly Row[] } = $props();

  /** Whether the triager has this positive now: its claim is running, or its run is open. */
  const checking = (observationId: string): boolean =>
    (intent.triagePending ?? []).some(
      (claim) =>
        claim.observationId === observationId &&
        claim.subject !== "result" &&
        (claim.status === "running" ||
          claim.runs.some((run) => run.endedAt === null)),
    );
</script>

<ol>
  {#each [...rows].reverse() as row (row.observationId)}
    {@const reason = reasonLabel(row.inconclusiveReason)}
    <li data-observation={row.observationId}>
      <PlaceLink
        {app}
        cls="observation-row"
        place={{
          kind: "observation",
          targetId: app.viewTargetId,
          observationId: row.observationId,
        }}
      >
        <span class="line">
          <span class="mono">{observationLabel(row.observationId)}</span>
          <OutcomePill outcome={row.outcome} />
          {#if row.outcome === "inconclusive" && reason !== undefined}
            <span class="faint">{reason}</span>
          {/if}
          {#if row.triage !== undefined}
            <span class={["triage", row.triage.status]} data-triage
              >Triage · {triageWord({
                ...row.triage,
                status:
                  row.triage.status === "pending" && checking(row.observationId)
                    ? "running"
                    : row.triage.status,
              })}</span
            >
          {/if}
          <span class="attempt">{attemptNumber(intent, row.attemptId)}</span>
          <span class="go" aria-hidden="true"
            ><IconAngleRight width="11" height="11" /></span
          >
        </span>
        {#if row.workerRefused === true}
          <span class="contested" data-worker-refused>{WORKER_REFUSED}</span>
        {/if}
        {#if row.triage?.contested !== undefined}
          <span class="contested" data-contested
            >{contestedWhy(intent, row.triage.contested)}</span
          >
        {/if}
        <span class="claim">{row.testedClaim}</span>
        {#if row.resultLine !== null}
          <span class="result">{row.resultLine}</span>
        {/if}
      </PlaceLink>
    </li>
  {/each}
</ol>

<style>
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    border-top: 1px solid var(--border-muted);
  }
  li :global(.observation-row) {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0 -8px;
    padding: 9px 8px;
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  li :global(.observation-row:hover) {
    background: var(--overlay-hover);
  }
  li :global(.observation-row:focus-visible) {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
  }
  .mono {
    font: 400 12px/20px var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .triage.pending,
  .contested {
    color: var(--state-fg-warning);
  }
  .attempt {
    margin-left: auto;
  }
  .attempt::first-letter {
    text-transform: uppercase;
  }
  .go {
    display: inline-flex;
    color: var(--icon-muted);
  }
  .claim {
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
</style>
