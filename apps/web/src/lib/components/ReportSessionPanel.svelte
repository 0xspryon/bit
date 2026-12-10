<script lang="ts">
  /**
   * One check session on a report, to read and not to message (findings loop F6b-2, A7
   * E10): a triage or a review run on a report a worker submitted — what bit gave it (the
   * report: its claim, impact, markers, the requests it cites and its proof files), its
   * conversation, and its verdict as the one card — with a way back to the list and a link
   * to the worker attempt the report was submitted under. The triager session's page, for a
   * report.
   *
   * There is no box: a check judges one report and ends. Nothing here acts — a failed review
   * is settled on its card on the goal page (A9b K3c), not from its session.
   */
  import {
    MAX_REPORT_DISMISSALS,
    type MarkerResultValue,
    type ReportSessionView,
  } from "@bit/contracts";

  import { triagerUnconfinedWarning } from "@bit/prompts";
  import { untrack } from "svelte";

  import type { App } from "../app.svelte";
  import { modelNameIn } from "../modelNames";
  import { returnedCheckWords } from "../reportsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import { IconAngleLeft } from "../icons";
  import Banner from "./Banner.svelte";
  import ChatShell from "./ChatShell.svelte";

  let { app }: { app: App } = $props();

  let view = $derived<ReportSessionView | undefined>(app.reports.session);
  let runId = $derived(app.reports.sessionRunId);
  let running = $derived(view !== undefined && view.run.endedAt === null);
  let review = $derived(
    (view?.run.stage ?? app.reports.sessionStage) === "review",
  );
  /**
   * The stage as the row that opened this page gave it: the transcript's label and its
   * closed line are fixed when the page mounts, before the session's read answers.
   */
  const reviewAtOpen = untrack(() => app.reports.sessionStage === "review");
  /** The kind's own name, as the list's agent filter says it. */
  let kind = $derived(review ? "Report reviewer" : "Triager");
  /** Said when the harness this check ran on does not confine it; absent on Claude Code. */
  let unconfined = $derived(
    view === undefined
      ? undefined
      : triagerUnconfinedWarning(
          view.run.driver ??
            app.harnesses.find(
              (instance) => instance.instanceId === view.run.instanceId,
            )?.driver,
          review ? "report_reviewer" : "triager",
        ),
  );

  /** The verdict, in the agent's own word. */
  let verdict = $derived.by(() => {
    if (view === undefined) return "";
    const { run, report } = view;
    if (run.endedAt === null) return review ? "Reviewing" : "Checking";
    switch (run.verdict) {
      case "accepted":
        return report.findingId === null
          ? "Accepted"
          : `Accepted · stored as ${report.findingId}, revision 1`;
      case "returned":
        // As its row in the list says it, the last return included (review 1, L3).
        return `Returned${returnedCheckWords({
          count: report.count,
          reportState: report.state,
          findingId: report.findingId,
        })}`;
      case "dismissed":
        return report.count === null
          ? "Dismissed"
          : `Dismissed · ${String(report.count)} of ${String(MAX_REPORT_DISMISSALS)}`;
      case "valid":
        return "Valid · sent to review";
      case "couldnt_check":
        return "Couldn't check";
      default:
        return "No verdict";
    }
  });
  let tone = $derived(
    view === undefined || view.run.endedAt === null
      ? "quiet"
      : view.run.verdict === "accepted" || view.run.verdict === "valid"
        ? "valid"
        : view.run.verdict === "returned" || view.run.verdict === "dismissed"
          ? "dismissed"
          : "unchecked",
  );

  /** The attempt the report was submitted under: where the header links back to. */
  let attemptPlace = $derived<Place | undefined>(
    view === undefined
      ? undefined
      : {
          kind: "goal",
          targetId: app.viewTargetId,
          goalId: view.report.goalId,
          tab: "intents",
          intent: view.report.intentId,
          attempt: view.report.attemptId,
        },
  );

  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    app.reports.closeSession();
    void applyPlace(app, place);
  };

  const RESULT_WORD: Record<MarkerResultValue, string> = {
    observed: "observed",
    not_observed: "not observed",
    not_checked: "not checked",
  };

  const WORDS = {
    working: "The check is running.",
    copyReply: "Copy the checker's reply",
    stopTurn: "",
    stopBackground: "",
    messageLabel: "",
    sendLabel: "",
    sendTitle: "",
    sendQueuedTitle: "",
    countTitle: "",
    questionsAsked: () => "",
  };

  const session = readOnlyChat({
    groups: () =>
      readOnlyGroups({
        replay:
          view === undefined
            ? undefined
            : {
                view: {
                  source: view.narration.source,
                  note: view.narration.note,
                  truncated: view.narration.truncated,
                  items: view.narration.items,
                  queued: [],
                  question: null,
                  at: view.run.endedAt ?? view.run.startedAt,
                  continuation: "fresh",
                },
                floor: 0,
              },
        live: [],
        conversationId: runId,
        routeOf: (item) => item.attemptId ?? null,
        working: running,
        agent: review ? "report reviewer" : "triager",
      }),
    label: reviewAtOpen ? "Report reviewer session" : "Triager session",
    empty: () =>
      view === undefined
        ? app.reports.sessionDetail !== ""
          ? app.reports.sessionDetail
          : "Reading this check session…"
        : view.narration.note,
    // No box (A7 E10): a check judges one report and ends.
    closed: reviewAtOpen
      ? "Report reviewer sessions can't be messaged"
      : "Triager sessions can't be messaged",
    turn: () => ({ working: running, background: false, stopping: false }),
    words: WORDS,
    footer: () => ({
      agent: kind,
      model: view?.run.model ?? "",
      name: (model: string) =>
        modelNameIn(
          app.harnesses,
          { instanceId: view?.run.instanceId ?? null },
          model,
        ),
    }),
  });
</script>

<div class="check" data-run={runId} data-report-check>
  <header class="check-head">
    <button class="back" onclick={() => app.reports.closeSession()}>
      <IconAngleLeft width="11" height="11" />
      Agent sessions
    </button>
    {#if view !== undefined}
      <h2 class="check-title">
        {review ? "Report review" : "Triage"} · {view.report.reportId}
      </h2>
      <span class="chip kind">{kind}</span>
      <span class={["chip", "verdict", tone]} data-verdict={tone}
        >{verdict}</span
      >
      {#if view.runs > 1}
        <span class="chip run">run {view.run.number} of {view.runs}</span>
      {/if}
      {#if attemptPlace !== undefined}
        <a
          class="checked"
          href={pathOf(attemptPlace)}
          onclick={(event) =>
            attemptPlace !== undefined && follow(attemptPlace, event)}
          >Checked {view.attemptNumber === null
            ? "an attempt"
            : `Attempt ${String(view.attemptNumber)}`}{view.question === null
            ? ""
            : ` · ${view.question}`}</a
        >
      {/if}
    {/if}
  </header>

  {#if unconfined !== undefined}
    <p class="unconfined" role="note" data-warning="triager-unconfined">
      {unconfined}
    </p>
  {/if}
  {#if app.reports.sessionDetail !== "" && view === undefined}
    <div class="check-notice">
      <Banner tone="danger">{app.reports.sessionDetail}</Banner>
    </div>
  {:else if view !== undefined}
    <!-- What bit gave it: the report as the worker submitted it. -->
    <section class="asked" aria-label="What it checked">
      <p class="asked-label">From bit · the report to check</p>
      <p class="claim">{view.report.claim}</p>
      {#if view.report.impact.trim() !== ""}
        <p class="result">
          <span class="lead">Impact</span>
          {view.report.impact}
        </p>
      {/if}
      {#if view.report.limitations.trim() !== ""}
        <p class="result">
          <span class="lead">Limitations</span>
          {view.report.limitations}
        </p>
      {/if}
      {#if view.report.markerResults.length > 0}
        <ul class="markers" aria-label="Markers">
          {#each view.report.markerResults as marker (marker.marker)}
            <li data-marker={marker.marker}>
              <span class="mono req">{marker.marker}</span>
              <span class="req-kind">{RESULT_WORD[marker.result]}</span>
              {#if marker.requestIds.length > 0}
                <span class="req-why mono">{marker.requestIds.join(", ")}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if view.report.citedRequests.length > 0}
        <ul class="cited" aria-label="Cited requests">
          {#each view.report.citedRequests as request (request)}
            <li><span class="mono req">{request}</span></li>
          {/each}
        </ul>
      {/if}
      {#if view.report.proofFiles.length > 0}
        <ul class="cited" aria-label="Proof files">
          {#each view.report.proofFiles as file (file)}
            <li data-proof={file}><span class="mono">{file}</span></li>
          {/each}
        </ul>
      {/if}
    </section>
    {#if view.run.endedAt !== null}
      <!-- The verdict as the one card: the checker's own words. -->
      <section class={["verdict-card", tone]} aria-label="Verdict">
        <p class="verdict-word">{verdict}</p>
        {#if view.run.reason !== null}
          <p class="verdict-reason">{view.run.reason}</p>
        {/if}
      </section>
    {/if}
    <div class="check-chat">
      {#key runId}
        <ChatShell session={session as never} id="report-session" floating />
      {/key}
    </div>
  {:else}
    <p class="reading" role="status">Reading this check session…</p>
  {/if}
</div>

<style>
  .check {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
  }
  .check-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border-muted);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .unconfined {
    margin: 0;
    padding: 8px 16px;
    border-bottom: 1px solid var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .back:hover {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .check-title {
    margin: 0;
    color: var(--text-base);
    font: 500 14px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 8px;
    border: 1px solid var(--border-muted);
    border-radius: 10px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .chip.verdict.valid {
    border-color: var(--state-border-success);
    color: var(--state-fg-success);
  }
  /* The only verdict in colour that asks something: the intent now waits on the operator. */
  .chip.verdict.unchecked {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .chip.run {
    border-style: dashed;
  }
  .checked {
    flex: 1 1 240px;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-underline-offset: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .checked:hover {
    color: var(--text-base);
  }
  .check-notice,
  .reading {
    margin: 0;
    padding: 16px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .asked {
    margin: 12px 16px 0;
    padding: 10px 12px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-md);
  }
  .asked-label {
    margin: 0 0 6px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }
  .claim {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .result {
    margin: 4px 0 0;
    color: var(--text-muted);
    font: 400 12.5px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .cited {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .markers {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .markers li {
    display: flex;
    gap: 8px;
    min-width: 0;
  }
  .lead {
    color: var(--text-base);
    font-weight: 500;
  }
  .cited li {
    display: inline-flex;
    gap: 6px;
    min-width: 0;
  }
  .req {
    color: var(--text-base);
  }
  .req-why {
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .verdict-card {
    margin: 10px 16px 0;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
  }
  .verdict-card.unchecked {
    border-color: var(--state-border-warning);
  }
  .verdict-word {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .verdict-reason {
    margin: 4px 0 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .check-chat {
    flex: 1 1 auto;
    min-height: 240px;
    display: flex;
    flex-direction: column;
  }
</style>
