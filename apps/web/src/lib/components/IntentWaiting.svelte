<script lang="ts">
  /**
   * What an intent waits on the operator for: positives nobody has checked (findings loop F4,
   * A9b K6) and reports whose review failed (F6b-1). Each holds the intent open. On the
   * intent's own page (`page`, A20) the cards take its width.
   */
  import { isIntentReopenable, type IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { workerName } from "../intentText";
  import ReportReviewFailedCard from "./ReportReviewFailedCard.svelte";
  import TriagePendingCard from "./TriagePendingCard.svelte";

  let {
    app,
    intent,
    page = false,
  }: { app: App; intent: IntentView; page?: boolean } = $props();

  /** Those left unchecked in YOLO mode (round yolo1) last: they hold nothing back. */
  let pending = $derived([
    ...(intent.triagePending ?? []),
    ...(intent.triageUnchecked ?? []),
  ]);
  let reports = $derived(intent.reportsWaiting ?? []);
  const attemptOf = (attemptId: string) =>
    intent.attemptList.find((attempt) => attempt.attemptId === attemptId);
</script>

{#if pending.length > 0}
  <section class="block triage-pending">
    {#each pending as triage (triage.triageId)}
      <TriagePendingCard
        {app}
        {triage}
        workerRunning={attemptOf(triage.attemptId)?.status === "running"}
        {page}
      />
    {/each}
  </section>
{/if}

{#if reports.length > 0}
  <section class="block triage-pending">
    {#each reports as report (report.reportId)}
      <ReportReviewFailedCard
        {app}
        {report}
        worker={workerName(
          attemptOf(report.attemptId) ?? { chainIndex: null },
          "the worker",
        )}
        ended={isIntentReopenable(intent.status)}
        {page}
      />
    {/each}
  </section>
{/if}

<style>
  .triage-pending {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
</style>
