<script lang="ts">
  /**
   * A report whose review failed (findings loop F6b-1, brought to A9b K3c in F6b-2): bit ran
   * the stage three times with no verdict, could not start it, or its triager could not
   * check, and stopped. Only the operator moves it on, and the intent is held open until
   * then.
   *
   * In the triage-pending card's shape: the warning border, the head (*Review failed · the
   * report could not be reviewed · holds this intent open*), the cause as its first line —
   * said by how it failed (F6b-1 review 1, n2) — what the report claims, its triage, the
   * stored failure, then the three ways forward. **Re-run** gives the stage a fresh session.
   * **Accept** asks once and stores the finding without the reviewer. **Return…** needs
   * notes — its button stays disabled until there are some — and sends the report back as a
   * reviewer's return would. *bit does not retry on its own.*
   */
  import type { ReportReviewFailedView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { reviewFailedCause, reviewFailedHead } from "../reportsText";
  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";

  let {
    app,
    report,
    worker = "the worker",
    ended = false,
    page = false,
  }: {
    app: App;
    report: ReportReviewFailedView;
    /** "Worker 1": who the report goes back to on Return. */
    worker?: string;
    /** Its intent is over: no worker starts on it until it is reopened. */
    ended?: boolean;
    /** On the intent's own page (A20): the page's width. */
    page?: boolean;
  } = $props();

  /** Left unchecked in YOLO mode (round yolo1): it holds nothing back. */
  let unchecked = $derived(report.uncheckedAt !== undefined);
  let returning = $state(false);
  let accepting = $state(false);
  let notes = $state("");
  let busy = $derived(app.reports.busy === report.reportId);
  let refusal = $derived(app.reports.refusals[report.reportId] ?? "");
</script>

<section
  class={["report-card", { page, unchecked }]}
  data-unchecked={unchecked ? "" : undefined}
  data-report={report.reportId}
  data-failure={report.failureKind}
  aria-label={unchecked ? "Report left unchecked" : "Report review failed"}
>
  <p class="head">
    <strong
      >{unchecked
        ? "Left unchecked"
        : report.stage === "triage"
          ? "Triage failed"
          : "Review failed"}</strong
    >
    <span class="what"
      >· {reviewFailedHead(report)} ·
      <span class="mono">{report.reportId}</span>
      <CopyButton text={report.reportId} label="Copy report id" /></span
    >
    <span class="holds"
      >· {unchecked ? "holds nothing back" : "holds this intent open"}</span
    >
  </p>
  <p class="why" data-part="cause">{reviewFailedCause(report)}</p>
  {#if unchecked}
    <p class="detail" data-part="unchecked">
      In YOLO mode bit does not wait for you: the worker was not told a verdict,
      and no finding was made of this report. You can still decide it here.
    </p>
  {/if}
  <p class="claim">{report.claim}</p>
  {#if report.stage === "review"}
    <p class="detail" data-part="triage">
      Triage was valid: the cited requests show the marker results.
    </p>
  {/if}
  <p class="detail" data-part="failure">{report.failure}</p>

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
        It goes back to {worker} with your note, the same as a reviewer return: the
        worker fixes it and submits again, or, if it has ended, the next worker is
        told.{#if ended}{" "}This intent has ended: reopen it to start that
          worker.{/if}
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
        You are accepting this without the reviewer. The finding is created from
        the report as {worker} wrote it, and says it was accepted by you without review.{#if ended}{" "}The
          intent itself stays as it ended.{/if}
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
        >Re-run {report.stage === "triage" ? "triage" : "review"}</Button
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
    <p class="quiet">bit does not retry on its own.</p>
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
  .page {
    max-width: none;
  }
  .unchecked {
    border-color: var(--border-base);
  }
  .unchecked .head {
    color: var(--text-base);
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
  .holds {
    color: var(--text-muted);
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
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
