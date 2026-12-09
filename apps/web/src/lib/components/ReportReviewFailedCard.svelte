<script lang="ts">
  /**
   * A report whose review failed (findings loop F6b-1, A9b): bit ran the stage three times
   * with no verdict, or could not run it, and stopped. Only the operator moves it on.
   *
   * Its first line says which stage failed and that the worker is still waiting; then the
   * worker's claim and the last failure; then the three ways forward. **Re-run** gives the
   * stage a fresh session. **Accept** stores the finding without the reviewer. **Return…**
   * needs notes — its button stays disabled until there are some — and sends the report back
   * to the worker with them.
   */
  import type { ReportReviewFailedView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";

  let { app, report }: { app: App; report: ReportReviewFailedView } = $props();

  let returning = $state(false);
  let accepting = $state(false);
  let notes = $state("");
  let busy = $derived(app.reports.busy === report.reportId);
  let refusal = $derived(app.reports.refusals[report.reportId] ?? "");
  let stage = $derived(report.stage === "triage" ? "triage" : "review");
</script>

<section
  class="report-card"
  data-report={report.reportId}
  aria-label="Report review failed"
>
  <p class="head">
    <strong>Report review failed</strong>
    <span class="what"
      >· <span class="mono">{report.reportId}</span>
      <CopyButton text={report.reportId} label="Copy report id" /> · its {stage} gave
      no verdict</span
    >
  </p>
  <p class="why">
    bit stopped checking this report. Its worker's wait answers "still
    reviewing" until you decide.
  </p>
  <p class="claim">{report.claim}</p>
  <p class="detail">{report.failure}</p>

  {#if returning}
    <div class="decide">
      <label class="notes">
        <span>What the worker should fix</span>
        <textarea
          rows="2"
          bind:value={notes}
          placeholder="What the report is missing or gets wrong"></textarea>
      </label>
      <p class="follows">
        The worker reads your notes with the verdict, and may submit again.
      </p>
      <div class="actions">
        <Button
          size="sm"
          variant="primary"
          disabled={notes.trim() === "" || busy}
          onclick={async () => {
            if (
              await app.reports.decide(report.reportId, "return", notes.trim())
            )
              returning = false;
          }}>Return</Button
        >
        <Button
          size="sm"
          disabled={busy}
          onclick={() => {
            returning = false;
          }}>Cancel</Button
        >
      </div>
    </div>
  {:else if accepting}
    <div class="decide">
      <p class="follows">
        You are accepting this report without the reviewer: its finding is
        stored.
      </p>
      <div class="actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onclick={async () => {
            if (await app.reports.decide(report.reportId, "accept"))
              accepting = false;
          }}>Accept</Button
        >
        <Button
          size="sm"
          disabled={busy}
          onclick={() => {
            accepting = false;
          }}>Cancel</Button
        >
      </div>
    </div>
  {:else}
    <div class="actions">
      <Button
        size="sm"
        disabled={busy}
        onclick={() => void app.reports.decide(report.reportId, "rerun")}
        >Re-run</Button
      >
      <Button
        size="sm"
        disabled={busy}
        onclick={() => {
          accepting = true;
        }}>Accept</Button
      >
      <Button
        size="sm"
        disabled={busy}
        onclick={() => {
          returning = true;
        }}>Return…</Button
      >
    </div>
  {/if}
  {#if refusal !== ""}
    <p class="refusal" role="alert">{refusal}</p>
  {/if}
</section>

<style>
  .report-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: 760px;
    padding: 12px 14px;
    border: 1px solid var(--state-border-warning);
    border-radius: 6px;
    background: var(--bg-base);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    margin: 0;
    color: var(--state-fg-warning);
    font: 400 12.5px/18px var(--font-sans);
  }
  .head strong {
    font-weight: 500;
  }
  .what {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .why {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .claim {
    margin: 4px 0 0;
    color: var(--text-base);
    font: 400 12.5px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .detail {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }
  .decide {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .notes textarea {
    padding: 6px 8px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    resize: vertical;
  }
  .follows {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal {
    margin: 4px 0 0;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
  }
</style>
