<script lang="ts">
  /**
   * Everything an attempt carries under its line (A9 H4b–H4g): what recovery, parking, a stop
   * or a wind-down did to it, its conditions and folder, the handoff summary, its reports and
   * triage records, and the messages it was sent. For the intent's unfolded row and for its
   * own page (`page`, A20), which also says what its session's compactions came to and copies
   * the folder.
   */
  import { splitBitMessage } from "@bit/prompts";

  import type { IntentAttemptView, IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { dayText } from "../dates";
  import {
    PARKED_NO_START,
    attemptChip,
    attemptCompactionLine,
    parkedWords,
    recoveryWords,
    verdictsToldWords,
    type AttemptRecovery,
  } from "../goalFormat";
  import { IconAngleRight } from "../icons";
  import {
    attemptCheckNote,
    criticalOutcome,
    startedFreshFrom,
    workerName,
  } from "../intentText";
  import { applyPlace } from "../place";
  import { routedInApp } from "../placeLink";
  import CopyButton from "./CopyButton.svelte";
  import ReportRecords from "./ReportRecords.svelte";
  import TriageRecords from "./TriageRecords.svelte";
  import When from "./When.svelte";

  let {
    app,
    intent,
    attempt,
    now,
    page = false,
  }: {
    app: App;
    intent: IntentView;
    attempt: IntentAttemptView;
    now: number;
    page?: boolean;
  } = $props();

  let chip = $derived(attemptChip(attempt));
  /** Its model refused, or nobody could say (round workerfb1). */
  let check = $derived(attemptCheckNote(attempt));
  let goalRunning = $derived(app.openGoalView?.status === "running");
  let compactions = $derived(
    page && (attempt.compaction?.count ?? 0) > 0
      ? attemptCompactionLine(attempt.compaction)
      : undefined,
  );
  /** What startup recovery did with an attempt, if the target's view lists it (M1). */
  const recoveryOf = (attemptId: string): AttemptRecovery | undefined =>
    app.liveRecoveries.find((recovery) => recovery.attemptId === attemptId);
  /** The newest attempt with a stored handoff summary: its summary is drawn open (H4b). */
  let latestHandoffId = $derived(
    intent.attemptList.findLast(
      (each) =>
        each.handoff?.state === "stored" && each.handoff.summary !== null,
    )?.attemptId,
  );
</script>

<div class={["under", { page }]}>
  {#if !page}
    {#if chip.reason !== undefined}
      <!-- The same reason on a line of its own, where the row is too narrow for
           its cell (a tablet with the side rail open): one of the two shows. -->
      <p class="quiet why-line">Inconclusive: {chip.reason}</p>
    {/if}
  {/if}
  {#if check !== undefined}
    <div class="check-note" data-check={attempt.check?.answer}>
      <p>{check.line}</p>
      {#if check.quote !== ""}<p class="quiet">
          It wrote: “{check.quote}”
        </p>{/if}
    </div>
  {/if}
  {#if recoveryOf(attempt.attemptId) !== undefined}
    {@const recovery = recoveryOf(attempt.attemptId)}
    <!-- What startup recovery did with it (bug-forge C1 fix 1, M1): the
           records bar's notice, on the attempt it is about. -->
    <p class="quiet recovery-line" data-recovery={recovery?.status}>
      {recovery === undefined ? "" : recoveryWords(recovery)}
    </p>
  {:else if attempt.status === "uncertain" && intent.attemptList.at(-1)?.attemptId === attempt.attemptId && (intent.status === "open" || intent.status === "claimed")}
    <!-- Parked now (F6c fix 1, n6): neither Resume nor Reopen is open to it —
           the parked line below says what happens, and what Stop does. -->
    <p class="quiet recovery-line" data-recovery="uncertain">
      bit could not learn how this attempt ended.{attempt.parked === undefined
        ? " Resume it with a worker, or Reopen the intent."
        : ""}
    </p>
  {/if}
  {#if attempt.parked !== undefined}
    <!-- Parked on its report (findings loop F6c): what it waits for, and why
           nothing else can be started on the intent meanwhile. -->
    <p class="quiet parked-line" data-parked={attempt.parked.with}>
      {parkedWords(attempt.parked, app.openGoalView?.status, attempt.status)}
      {goalRunning ? PARKED_NO_START : ""}
    </p>
  {/if}
  {#if (attempt.verdictsTold ?? []).length > 0}
    <!-- The verdict its first message carried (F6c): the parked session bit
           woke, or a fresh worker told in its place. -->
    <p class="quiet verdict-told" data-verdict-told>
      {verdictsToldWords(attempt.verdictsTold ?? [])}
    </p>
  {/if}
  {#if (attempt.reopenRefused ?? null) !== null}
    <!-- Resume could not reopen the paused session (bug-forge C4), or a wake
           the parked one (F6c). -->
    <p class="quiet started-fresh">
      Started fresh: the {startedFreshFrom(intent, attempt)} session could not be
      reopened — {attempt.reopenRefused}.
    </p>
  {/if}
  {#if (attempt.resumedAs ?? null) !== null}
    <p class="quiet resumed-as">
      Resumed as attempt {attempt.resumedAs?.number} in the same session.
    </p>
  {/if}
  {#if (attempt.folder ?? null) !== null}
    <!-- Where its session ran (goal port W1). -->
    <p class="quiet folder-line">
      <span class="folder-word">Folder</span>
      <span class="mono folder">{attempt.folder}</span>
      {#if page}<CopyButton
          text={attempt.folder ?? ""}
          label="Copy folder path"
        />{/if}
    </p>
  {/if}
  {#if attempt.conditions !== ""}
    <p class="quiet">Conditions: {attempt.conditions}</p>
  {/if}
  {#if attempt.stop !== null && attempt.stop.by === "planner" && (attempt.stop.message ?? "") !== ""}
    <!-- A planner round's stop (slice 6c, H4g): the message in full, folded. -->
    <details class="fold stop-message">
      <summary
        ><IconAngleRight width="10" height="10" /> Stop message to the worker{" "}<span
          class="faint"
          >· from the planner{attempt.stop.roundNumber == null
            ? ""
            : ` · round ${String(attempt.stop.roundNumber)}`} · <When
            at={attempt.stop.at}
          /></span
        ></summary
      >
      <p class="body">{attempt.stop.message}</p>
    </details>
  {:else if attempt.stop !== null && attempt.stop.by !== "planner"}
    <p class="quiet stop-line">
      Stopped by you{attempt.stop.atGoalAgentRequest === true
        ? " at the goal agent's request"
        : attempt.stop.reason === null
          ? ""
          : ` — “${attempt.stop.reason}”`}, <When at={attempt.stop.at} />.
    </p>
    {#if attempt.stop.atGoalAgentRequest === true && (attempt.stop.goalAgentReason ?? "") !== ""}
      <!-- The goal agent's reason (slice 6a fix 4, L5). -->
      <p class="quiet stop-reason">
        Its reason: {attempt.stop.goalAgentReason}
      </p>
    {/if}
  {/if}
  {#if attempt.windDown != null && attempt.stop === null}
    {@const wind = attempt.windDown}
    <!-- Its goal's wind-down (slice 6d, phase B): what happened, and the request in full. -->
    <p class="quiet">
      {wind.why === "paused"
        ? "The goal was paused"
        : wind.why === "ended"
          ? "The goal was ended"
          : "The goal was completed"}: asked to wind down <When
        at={wind.at}
      />{attempt.status === "running"
        ? ". It is wrapping up."
        : wind.forceStoppedAt !== null
          ? `, force-stopped ${dayText(wind.forceStoppedAt)} when its window ran out.`
          : (wind.end ?? null) === "server_stopped"
            ? ". The server stopped while it wound down, before it answered."
            : (wind.end ?? null) === "lost"
              ? ". Its session ended while it wound down, before it answered."
              : (wind.end ?? null) === "stopped"
                ? ". It was stopped before it answered."
                : ". It wrapped up in time."}
      {#if attempt.status !== "running" && wind.why === "paused"}The intent
        keeps its place for the next attempt.{/if}
    </p>
    {#if (wind.refused ?? null) !== null}
      <p class="quiet">
        Its harness would not take the request: {wind.refused}
      </p>
    {/if}
    {#if wind.uncertainCall !== null}
      <div class="quiet uncertain-calls">
        In flight when it was stopped, outcome unknown:
        <ul>
          {#each wind.uncertainCall.split("\n") as call, index (index)}
            <li class="mono">{call}</li>
          {/each}
        </ul>
      </div>
    {:else if (wind.end ?? null) === "server_stopped" || (wind.end ?? null) === "lost"}
      <p class="quiet">Whether its last tool calls took effect is unknown.</p>
    {/if}
    {#if wind.message !== ""}
      <details class="fold stop-message">
        <summary
          ><IconAngleRight width="10" height="10" /> Wind-down request to the worker{" "}<span
            class="faint">· from bit · <When at={wind.at} /></span
          ></summary
        >
        <p class="body">
          {splitBitMessage(wind.message)?.framing ?? wind.message}
        </p>
      </details>
    {/if}
  {/if}
  {#if attempt.startRefusal !== null}
    <p class="quiet">Could not start: {attempt.startRefusal}</p>
  {:else if attempt.failure !== null}
    <p class="quiet">Failed: {attempt.failure}</p>
  {/if}
  {#if attempt.handoff !== null}
    {#if attempt.handoff.state === "stored" && attempt.handoff.summary !== null}
      <!-- The newest summary is open (H4b): the note the next worker starts from. -->
      <details
        class="fold boxed handoff"
        open={attempt.attemptId === latestHandoffId}
      >
        <summary
          ><IconAngleRight width="10" height="10" /> Handoff summary{" "}<span
            class="faint"
            >· written by Worker {(attempt.chainIndex ?? 0) + 1} for the next worker</span
          ></summary
        >
        <p class="body">{attempt.handoff.summary}</p>
      </details>
    {:else if attempt.handoff.state === "pending"}
      <p class="quiet" role="status">
        Writing its handoff summary for the next worker…
      </p>
    {:else if attempt.handoff.state === "missing"}
      <p class="quiet">
        No handoff summary: {attempt.handoff.reason ?? "none was written"}. The
        next worker reads this attempt itself.
      </p>
    {/if}
  {/if}
  {#if (intent.reports ?? []).some((report) => report.attemptId === attempt.attemptId)}
    <!-- Its reports and where each went (findings loop F6b-2, A9b K3b–K3c). -->
    <ReportRecords
      reports={(intent.reports ?? []).filter(
        (report) => report.attemptId === attempt.attemptId,
      )}
      failed={intent.reportsWaiting ?? []}
      {now}
      worker={workerName(attempt, "The worker")}
      workerRunning={attempt.status === "running"}
      parkedOn={intent.parked?.reportId}
      findingPlace={(findingId) => ({
        kind: "finding",
        targetId: app.viewTargetId,
        findingId,
      })}
      openFinding={(findingId, event) => {
        if (!routedInApp(event)) return;
        event.preventDefault();
        void applyPlace(app, {
          kind: "finding",
          targetId: app.viewTargetId,
          findingId,
        });
      }}
    />
  {/if}
  {#if (attempt.triage ?? []).length > 0}
    <!-- Its positives and what the triager made of each (F4, A9b K7). A
           dismissed one is listed here and nowhere else. -->
    <TriageRecords
      claims={attempt.triage ?? []}
      {now}
      worker={workerName(attempt, "The worker")}
    />
  {/if}
  {#if attempt.steers.length > 0}
    <details class="fold">
      <summary
        ><IconAngleRight width="10" height="10" />
        {attempt.steers.length === 1
          ? "1 steer from the planner"
          : `${String(attempt.steers.length)} steers from the planner`}</summary
      >
      <ul class="steers">
        {#each attempt.steers as steer (steer.messageId)}
          <li>
            <span class="faint"
              >{steer.roundNumber === null
                ? "A round"
                : `Round ${String(steer.roundNumber)}`} · main agent ·
              <When at={steer.deliveredAt} /></span
            >
            <p class="body">{steer.message}</p>
          </li>
        {/each}
      </ul>
    </details>
  {/if}
  {#if attempt.goalMessages.length > 0}
    <!-- Messages from goal-agent sessions (slice 6a), with the approval when critical. -->
    <ul class="steers goal-messages">
      {#each attempt.goalMessages as message (message.messageId)}
        <li>
          <span class="quiet"
            >Message from the goal agent (session {message.sessionTitle ??
              message.goalSessionId}) · <When
              at={message.deliveredAt}
            />{message.critical
              ? ` · critical, approved by you once${message.approvedAt === null ? "" : ` ${dayText(message.approvedAt)}`}`
              : ""}</span
          >
          <p class="body">{message.message}</p>
          {#if message.why.trim() !== ""}
            <p class="quiet">Why: {message.why}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if attempt.criticalRequests.length > 0}
    <!-- Stop requests and critical messages that were not sent (slice 6a). -->
    <ul class="steers critical-requests">
      {#each attempt.criticalRequests as request (request.actionId)}
        <li>
          <span class="quiet"
            >{request.kind === "stop"
              ? "Stop requested by the goal agent"
              : request.state === "approved"
                ? "Critical message from the goal agent, approved by you"
                : "Critical message asked by the goal agent"} (session
            {request.sessionTitle ?? request.goalSessionId}) · <When
              at={request.requestedAt}
            /> · {criticalOutcome(request)}</span
          >
          {#if request.message !== null}
            <p class="body">{request.message}</p>
          {/if}
          <p class="quiet">
            {request.kind === "stop" ? "Reason" : "Why"}: {request.why}
          </p>
        </li>
      {/each}
    </ul>
  {/if}
  {#if compactions !== undefined}
    <p class="quiet" data-compaction>{compactions}</p>
  {/if}
</div>

<style>
  p {
    margin: 0;
    overflow-wrap: anywhere;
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
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .under {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0 0 8px 84px;
  }
  .check-note {
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .under:empty {
    display: none;
  }
  .folder {
    overflow-wrap: anywhere;
  }
  .fold summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
    list-style: none;
  }
  .fold summary::-webkit-details-marker {
    display: none;
  }
  .fold summary :global(svg) {
    color: var(--icon-muted);
    transition: transform 120ms ease;
  }
  .fold[open] summary :global(svg) {
    transform: rotate(90deg);
  }
  .fold summary .faint {
    font-weight: 400;
  }
  .fold[open],
  .fold.boxed {
    max-width: 700px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  .fold.boxed {
    max-width: none;
  }
  .body {
    margin-top: 6px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    white-space: pre-wrap;
    text-wrap: pretty;
  }
  .steers {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 6px;
  }
  .uncertain-calls ul {
    margin: 2px 0 0;
    padding-left: 16px;
    list-style: disc;
  }
  /* An unknown outcome (M1): a fact the operator acts on. Other verdicts stay quiet. */
  .recovery-line[data-recovery="uncertain"] {
    color: var(--state-fg-warning);
  }
  /* The reason's line under the row: only where the row has no room for its cell. */
  .why-line {
    display: none;
  }
  @container (max-width: 820px) {
    .why-line {
      display: block;
    }
  }
  .under.page {
    gap: 8px;
    margin: 0;
  }
  .page .folder-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .folder-word {
    flex: none;
  }
  .page .folder {
    flex: 0 1 auto;
    min-width: 0;
  }
</style>
