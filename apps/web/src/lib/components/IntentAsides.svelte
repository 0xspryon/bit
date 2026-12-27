<script lang="ts">
  /**
   * What an intent's status leaves out, under it in the table's row (A9b K1–K4): what its
   * parked worker waits for, how strong its result is, what waits for you or for bit. On the
   * intent's own page (`page`, A20) the same words follow the status in one line; the table
   * says a place in line, who runs it and when it ended itself.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import {
    hasUnknownOutcome,
    intentKindAside,
    reasonLabel,
    parkedRowWords,
    startedAutomatically,
  } from "../goalFormat";
  import { finishedAt, intentGroupOf } from "../intentGroups";
  import { placeWords, rejectedBy } from "../intentText";
  import { reportRowWords } from "../reportsText";
  import IntentNeeds from "./IntentNeeds.svelte";
  import IntentRunning from "./IntentRunning.svelte";
  import When from "./When.svelte";

  let {
    app,
    intent,
    page = false,
  }: { app: App; intent: IntentView; page?: boolean } = $props();

  const waits = (kind: "outcome_unknown" | "triage_pending"): boolean =>
    (intent.needsYou ?? []).some((need) => need.kind === kind);
  /** A finished one in the table: why, or by whom, before when. */
  let ended = $derived(!page && intentGroupOf(intent) === "finished");
  let endedWhy = $derived(
    intent.status === "rejected"
      ? rejectedBy(intent.rejection)
      : intent.status === "completed_inconclusive" &&
          intentKindAside(intent) === undefined
        ? reasonLabel(intent.inconclusiveReason)
        : undefined,
  );

  /** Whether startup recovery reconciled this intent's newest attempt (M1). */
  let reconciled = $derived.by(() => {
    const newest = intent.attemptList.at(-1)?.attemptId;
    return (
      newest !== undefined &&
      app.liveRecoveries.some((recovery) => recovery.attemptId === newest)
    );
  });
</script>

<div class={{ page }}>
  {#if intent.parked !== undefined}
    <!-- Its worker is parked on a report (findings loop F6c): what it
       waits for. It wraps, as the kind's result does. -->
    <span class="aside wraps" data-parked={intent.parked.with}
      >{parkedRowWords(intent.parked, app.openGoalView?.status)}</span
    >
  {/if}
  {#if intentKindAside(intent) !== undefined}
    <!-- How strong the result is: "markers absent · 2 workers". It wraps
       rather than being cut (F5 review 1, N1): at 1280 px "precondition
       unreachable · 1 worker" lost its worker count to the ellipsis. -->
    <span class="aside wraps" data-kind-result title={intentKindAside(intent)}
      >{intentKindAside(intent)}</span
    >
  {/if}
  {#if (intent.needsYou ?? []).length > 0}
    <!-- What waits for you, and since when (round intentgroups). -->
    <IntentNeeds {intent} led={!page} />
  {/if}
  {#if hasUnknownOutcome(intent) && !waits("outcome_unknown")}
    <!-- Its newest attempt's outcome is unknown (bug-forge C1 fix 1, M1): said on an ended
       goal too, where nobody is asked to run it again. -->
    <span class="aside warn">outcome unknown · last attempt</span>
  {:else if reconciled}
    <span class="aside">reconciled after a restart</span>
  {/if}
  {#if (intent.triagePending ?? []).length > 0 && !waits("triage_pending")}
    <span class="aside">waiting for the triager</span>
  {/if}
  {#if (intent.reportsWaiting ?? []).length === 0 && reportRowWords( intent.reports, intent.attemptList.some((attempt) => attempt.status === "running") ) !== undefined}
    <!-- Where its newest report stands (findings loop F6b-2, A9b K3, K3b): a
       quiet state, nothing asked of anyone. -->
    <span class="aside" data-report-state
      >{reportRowWords(
        intent.reports,
        intent.attemptList.some((attempt) => attempt.status === "running"),
      )}</span
    >
  {/if}
  {#if !page}<IntentRunning {intent} />{/if}
  {#if intent.status === "claimed" && startedAutomatically(intent)}
    <span class="aside">started automatically</span>
  {/if}
  {#if page && intent.status === "open" && intent.runsNext !== undefined}
    <!-- Its place in the order the loop starts them (round intentorder), from the server. -->
    <span class="aside" data-place={intent.runsNext}
      >{placeWords(intent.runsNext)}</span
    >
  {/if}
  {#if intent.status === "open" && intent.waiting !== undefined && (intent.needsYou ?? []).length === 0}
    <span class="aside">
      waiting: {intent.waiting === "target_at_capacity"
        ? "target at capacity"
        : "goal at capacity"}
    </span>
  {/if}
  {#if ended}
    <span class="aside" data-ended
      >{endedWhy === undefined ? "" : `${endedWhy} · `}<When
        at={finishedAt(intent)}
      /></span
    >
  {/if}
</div>

<style>
  .aside {
    display: block;
    margin-top: 2px;
    overflow: hidden;
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .aside.warn {
    color: var(--state-fg-warning);
  }
  /* A result's strength is read whole: two lines fit the row's height. */
  .aside.wraps {
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
  }
  /* The table's narrow Status column: the words wrap rather than end in dots. */
  @media (max-width: 900px) {
    .aside {
      overflow: visible;
      white-space: normal;
    }
  }
  .page {
    display: contents;
  }
  .page .aside {
    display: inline;
    margin: 0;
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .page .aside::before {
    content: "· ";
    color: var(--text-faint);
  }
</style>
