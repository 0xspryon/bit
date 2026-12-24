<script lang="ts">
  /**
   * A finding intent's markers (findings loop F5, A9b K2–K4), exactly as the planner declared
   * them, each with what the newest attempt that reported them saw. *Not checked yet* until
   * then. On the intent's own page (`page`, A20) the result stands under what was declared.
   */
  import {
    MARKER_KIND_LABELS,
    isIntentCompleted,
    markerResultLabel,
    type IntentView,
  } from "@bit/contracts";

  let { intent, page = false }: { intent: IntentView; page?: boolean } =
    $props();

  let markers = $derived(intent.markers ?? []);
  /** Whether any worker of the intent is running: a marker then waits on it. */
  let running = $derived(
    intent.attemptList.some((attempt) => attempt.status === "running"),
  );
  /** Whether the intent has reached an outcome: its workers are done. */
  let settled = $derived(isIntentCompleted(intent.status));
</script>

<ol class={["markers", { page }]}>
  {#each markers as marker (marker.id)}
    <li class="marker" data-marker={marker.id} data-marker-kind={marker.kind}>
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

<style>
  ol {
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
  .page .marker {
    grid-template-columns: 132px minmax(0, 1fr);
    padding: 11px 14px;
  }
  .page .declared {
    color: var(--text-muted);
  }
  .page .result {
    grid-column: 2;
    color: var(--text-base);
  }
  .page .result.unchecked {
    color: var(--text-faint);
  }
  @container (max-width: 480px) {
    .page .marker {
      grid-template-columns: minmax(0, 1fr);
    }
    .page .result {
      grid-column: 1;
    }
  }
</style>
