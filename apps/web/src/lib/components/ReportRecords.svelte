<script lang="ts">
  /**
   * An attempt's reports (findings loop F6b-2, A9b K3b–K3c): each report its worker
   * submitted and where it went — being triaged, under review, returned with the reviewer's
   * notes (n of 3), dismissed with the triager's reason (n of 3), accepted → F-n, or a review
   * that failed with the times its runs ended. In the triage records' shape, one quiet box
   * under the attempt. Nothing here asks for the operator: a failed review asks on its own
   * card above the attempts.
   */
  import type {
    IntentReportView,
    ReportReviewFailedView,
  } from "@bit/contracts";

  import { pathOf, type Place } from "../place";
  import {
    failedRunsLine,
    reportRecordCount,
    reportRecordHead,
    reportRecordNote,
  } from "../reportsText";
  import { clockLabel } from "../chatShell";
  import When from "./When.svelte";

  let {
    reports,
    failed,
    now,
    worker,
    workerRunning,
    parkedOn = undefined,
    findingPlace,
    openFinding,
  }: {
    reports: readonly IntentReportView[];
    /** The failed reviews of these reports, by report id: their runs' times. */
    failed: readonly ReportReviewFailedView[];
    now: number;
    /** "Worker 2". */
    worker: string;
    /** Whether that worker is still running: it is the one fixing a returned report. */
    workerRunning: boolean;
    /** The report the intent's parked worker waits on (findings loop F6c), if any. */
    parkedOn?: string | undefined;
    /** Where a finding opens. */
    findingPlace: (findingId: string) => Place;
    /** Opens a finding in the app, for a plain click. */
    openFinding: (findingId: string, event: MouseEvent) => void;
  } = $props();

  let newest = $derived(reports.at(-1));
</script>

<div class="reports" data-report-records>
  <ol class="records">
    {#each reports as report, index (report.reportId)}
      {@const count = reportRecordCount(report)}
      {@const note = reportRecordNote(
        report,
        worker,
        workerRunning && report === newest,
        reports[index + 1]?.reportId,
        parkedOn === report.reportId,
      )}
      {@const failure = failed.find(
        (each) => each.reportId === report.reportId,
      )}
      <li
        class={["record", report.state]}
        data-state={report.state}
        data-report={report.reportId}
      >
        <p class="line">
          <span class="verdict">
            {#if report.state === "accepted" && report.findingId !== null}
              Report accepted → <a
                href={pathOf(findingPlace(report.findingId))}
                data-finding={report.findingId}
                onclick={(event) =>
                  report.findingId !== null &&
                  openFinding(report.findingId, event)}>{report.findingId}</a
              >
            {:else}
              {reportRecordHead(report)}
            {/if}
          </span>
          {#if count !== ""}<span class="of">· {count}</span>{/if}
          <span class="at"
            >· <span class="mono">{report.reportId}</span> ·
            {#if report.state === "reviewing" || report.state === "triaging" || report.state === "received"}since
            {/if}<When at={report.updatedAt} {now} /></span
          >
        </p>
        {#if report.notes !== null && (report.state === "returned" || report.state === "dismissed")}
          <p class="reason">
            {report.decidedBy === "operator"
              ? "You"
              : report.state === "dismissed"
                ? "Triager"
                : "Reviewer"}: {report.notes}
          </p>
        {/if}
        {#if failure !== undefined}
          <p class="note" data-part="failed-runs">
            {failedRunsLine(failure, (at) => clockLabel(at), worker)}
          </p>
        {:else if note !== undefined}
          <p
            class={["note", report.state === "accepted" && "accepted-by"]}
            data-part="note"
          >
            {note}
          </p>
        {/if}
      </li>
    {/each}
  </ol>
</div>

<style>
  .reports {
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  .records {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 6px;
    margin: 0;
    font: 400 12.5px/18px var(--font-sans);
  }
  .verdict {
    color: var(--text-base);
    font-weight: 500;
  }
  .record.review_failed .verdict {
    color: var(--state-fg-warning);
  }
  .of,
  .at {
    color: var(--text-muted);
    font: 400 11.5px/16px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  .reason,
  .note {
    margin: 2px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .reason {
    color: var(--text-base);
    white-space: pre-wrap;
  }
</style>
