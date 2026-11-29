<script lang="ts">
  /**
   * One intent's details on the Intents tab (goal-loop slice 5a, A9 H4–H4g): where it came
   * from, its status box, its chain of workers, every attempt with its outcome, its handoff
   * summary and the steers it received, and its history.
   *
   * **The chain is drawn from the server's fields, never re-derived.** `chain` is the
   * workers in order and `chainNext` the next one while it runs; each attempt names the
   * worker it ran as (`chainIndex`). A worker's line says what became of it: the attempt it
   * ran, running now, next, or still to come.
   *
   * **The two attempt actions are here, not in the row menu**: Stop worker… on the running
   * attempt, and Resume in another worker… on the latest stopped, uncertain or failed one of
   * an open intent (H4g). Both open the tab's dialogs; the server says what it did.
   */
  import { splitBitMessage } from "@bit/prompts";
  import { tick, untrack } from "svelte";

  import type { IntentView } from "@bit/contracts";

  import Button from "./Button.svelte";
  import TranscriptPanel from "./TranscriptPanel.svelte";
  import {
    attemptStateLabel,
    closureText,
    durationText,
    outcomeSentence,
    pillWords,
    ranAsPlanned,
    resumableAttempt,
    resumeWorkerIndex,
    whenText,
    workerFromText,
    suggestionWords,
    historyText,
  } from "../goalFormat";
  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";

  let { app, intent, id }: { app: App; intent: IntentView; id: string } =
    $props();

  /**
   * This intent's observations with the assets each linked (goal port G1), from the goal's
   * observation digest. Read when the details open, and again when the intent's count of
   * observations moves.
   */
  let observationTotal = $derived(
    intent.attemptList.reduce(
      (total, attempt) => total + attempt.observationCount,
      0,
    ),
  );
  $effect(() => {
    const goalId = app.openGoalId;
    if (observationTotal === 0 || goalId === "") return;
    untrack(() => void app.loadGoalObservations(goalId));
  });
  let observations = $derived(
    app.goalObservations.filter(
      (observation) => observation.intentId === intent.intentId,
    ),
  );
  /** Which attempt of this intent recorded it, by number. */
  const attemptNumber = (attemptId: string): string => {
    const found = intent.attemptList.find(
      (attempt) => attempt.attemptId === attemptId,
    );
    return found === undefined ? "" : `attempt ${String(found.number)}`;
  };

  /** What came of a goal agent's critical request (slice 6a), in a few words. */
  const criticalOutcome = (
    request: IntentView["attemptList"][number]["criticalRequests"][number],
  ): string => {
    const stop = request.kind === "stop";
    switch (request.state) {
      case "pending":
        return "waiting on you";
      case "approved":
        // An approval bit could not confirm says so (slice 6a fix 4, F1).
        if (request.outcome?.startsWith("uncertain") === true)
          return stop
            ? "stop uncertain: bit could not confirm it was stopped"
            : "delivery uncertain: bit could not confirm it reached the worker. It may have; check the worker before approving it again";
        return stop ? "stopped by you" : "approved by you";
      case "read_only":
        return "you chose read-only instead; nothing was sent";
      case "denied":
        return stop
          ? "you did not stop it"
          : `you did not approve it; nothing was sent${request.outcome === null ? "" : ` (${request.outcome})`}`;
      case "dismissed":
        return stop
          ? "put away; nothing was stopped"
          : "put away; nothing was sent";
      case "withdrawn":
        // The stored outcome already starts "withdrawn: " (goal port P7, live): said once.
        return `withdrawn${request.outcome === null ? "" : `: ${request.outcome.replace(/^withdrawn: /, "")}`}`;
    }
  };

  /**
   * Focus on a just-started attempt once it is listed here (fix 1, L5): Resume in another
   * worker… and Start run take away the control that was pressed, and focus must land on
   * what it started rather than on the page.
   */
  $effect(() => {
    const want = app.attemptFocus;
    if (want === null || want.intentId !== intent.intentId) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.attemptFocus = null;
      return;
    }
    if (!intent.attemptList.some((each) => each.attemptId === want.attemptId))
      return;
    void tick().then(() => {
      const node = document
        .getElementById(id)
        ?.querySelector<HTMLElement>(
          `li[data-attempt="${CSS.escape(want.attemptId)}"]`,
        );
      if (node === null || node === undefined) return;
      node.focus();
      if (app.attemptFocus === want) app.attemptFocus = null;
    });
  });

  /** Ticks once a second while an attempt runs, so its duration moves. */
  let now = $state(Date.now());
  $effect(() => {
    if (!intent.attemptList.some((attempt) => attempt.status === "running"))
      return;
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  /** The attempt Resume in another worker… continues from (`resumableAttempt`). */
  let resumable = $derived(resumableAttempt(intent));
  /** The intent's own suggestion, as a pill reads (goal port P6). */
  let suggested = $derived(suggestionWords(intent.suggestion, app.harnesses));

  /**
   * What a chain worker actually ran on (fix 1 nit): its latest attempt's pill, with the
   * planned one beside it when the operator's Run override changed what the chain named.
   * A field the chain left to the default is not a difference.
   */
  const ranAs = (
    index: number,
    planned: IntentView["chain"][number]["pill"],
  ): { readonly actual: string; readonly planned: string | null } | null => {
    const last = intent.attemptList
      .filter((attempt) => attempt.chainIndex === index)
      .at(-1);
    if (last === undefined) return null;
    return {
      actual: pillWords(last.pill, app.harnesses),
      planned: ranAsPlanned(planned, last.pill)
        ? null
        : pillWords(planned, app.harnesses),
    };
  };

  /** What one chain worker came to: its attempts, running, next, or to come. */
  const workerState = (index: number): string => {
    const ran = intent.attemptList.filter(
      (attempt) => attempt.chainIndex === index,
    );
    const running = ran.find((attempt) => attempt.status === "running");
    if (running !== undefined) return "running now";
    const last = ran.at(-1);
    if (last !== undefined) {
      // Only the label's own first letter: a planner's two-word reason keeps its case
      // ("stopped by planner · Looping", goal port B1, live).
      const label = attemptStateLabel(last);
      return `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
    }
    if (intent.status === "claimed" && intent.chainNext === index)
      return "next";
    return intent.status === "claimed" || intent.status === "open"
      ? "queued"
      : "not run";
  };

  let goalOpen = $derived(
    app.openGoalView !== undefined &&
      (app.openGoalView.status === "running" ||
        app.openGoalView.status === "paused"),
  );
  let goalRunning = $derived(app.openGoalView?.status === "running");
  let outcome = $derived(outcomeSentence(intent));
  let transcriptHere = $derived(
    app.transcriptAttemptId !== "" &&
      intent.attemptList.some(
        (attempt) => attempt.attemptId === app.transcriptAttemptId,
      ),
  );

  /**
   * The chain worker's own definition, when the attempt ran as another one (slice 5b fix 1,
   * M1: Resume in another worker… "Runs as"); `undefined` when it ran as its own.
   */
  const plannedDefinition = (
    attempt: IntentView["attemptList"][number],
  ): string | undefined => {
    const own =
      attempt.chainIndex === null
        ? undefined
        : intent.chain[attempt.chainIndex]?.definitionId;
    return own === undefined || own === attempt.definitionId ? undefined : own;
  };
</script>

<div class="details" {id}>
  <section class="origin">
    <h3>Generated in</h3>
    <p>
      {#if intent.promotion !== null}
        A planner round's main agent{intent.promotion.note === null
          ? ""
          : `: ${intent.promotion.note}`}
      {:else}
        Added by you
      {/if}
      {#if intent.status === "claimed" && intent.claimedByAttemptId !== null}
        · claimed by attempt <span class="mono"
          >{intent.claimedByAttemptId}</span
        >
      {/if}
    </p>
  </section>

  {#if intent.status === "proposed"}
    <div class="box">
      <strong>Waiting for your approval</strong>
      <p>
        {intent.promotion?.approvalReason ??
          "The goal asks for approval on every new intent."} Approve it from the row's
        actions and it can run; Reject it if it should not be tested.
      </p>
    </div>
  {:else if intent.status === "rejected" && intent.rejection !== null}
    <div class="box">
      <strong>Rejected by you · not to be tested</strong>
      <p>
        {intent.rejection.reason} It keeps its history, and nothing runs it unless
        you Reopen it.
      </p>
    </div>
  {:else if intent.status === "closed_by_planner" && intent.closure !== null}
    <div class="box">
      <strong>Closed by planner · not a test result</strong>
      <p>{closureText(intent.closure)}</p>
    </div>
  {:else if outcome !== null}
    <div class={["box", intent.status]}>
      <strong>{outcome}</strong>
      <p>
        Reopen makes it eligible again — for example to test it under other
        conditions. Its attempts and this outcome stay in its history.
      </p>
    </div>
  {/if}

  <section>
    <h3>Workers · they run one after another</h3>
    {#if suggested !== null}
      <!-- The intent's own suggestion (goal port P6): what its goal-default worker runs on. -->
      <p class="suggested">
        Suggested for this intent: <span class="mono">{suggested}</span>
        {#if intent.suggestion.instanceId !== null}
          — the goal's default worker runs there.
        {/if}
      </p>
    {/if}
    <ol class="workers">
      {#each intent.chain as worker, index (index)}
        {@const ran = ranAs(index, worker.pill)}
        <li class={["worker", intent.chainNext === index && "next"]}>
          <span class="number">{index + 1}</span>
          <!-- One grid cell, so "planned: …" never pushes the state onto a row of its
               own (fix 2 nit). -->
          <span class="pill-cell">
            {#if worker.definitionId !== "worker"}
              <!-- A custom worker definition it runs as (slice 5b); bit's goes unnamed. -->
              <span class="definition mono">{worker.definitionId}</span>
            {/if}
            <span class="pill mono"
              >{ran?.actual ?? pillWords(worker.pill, app.harnesses)}</span
            >
            {#if ran?.planned != null}
              <span class="planned mono">planned: {ran.planned}</span>
            {/if}
          </span>
          <span class="from">{workerFromText(worker, intent.suggestion)}</span>
          <span class="state">{workerState(index)}</span>
          {#if worker.why}<span class="why">“{worker.why}”</span>{/if}
        </li>
      {/each}
    </ol>
  </section>

  {#if intent.attemptList.length > 0}
    <section>
      <h3>Attempts</h3>
      <ol class="attempts" reversed>
        {#each [...intent.attemptList].reverse() as attempt (attempt.attemptId)}
          <li
            class="attempt"
            data-attempt={attempt.attemptId}
            tabindex="-1"
            aria-label="Attempt {attempt.number}"
          >
            <div class="line">
              <strong>Attempt {attempt.number}</strong>
              <span
                class={[
                  "state-chip",
                  attempt.status === "running" && "running",
                  attempt.result,
                ]}>{attemptStateLabel(attempt)}</span
              >
              <span class="quiet">
                {attempt.chainIndex === null
                  ? "Worker"
                  : `Worker ${String(attempt.chainIndex + 1)}`} ·
                {#if attempt.definitionId !== "worker" || plannedDefinition(attempt) !== undefined}
                  <!-- The definition it actually ran as (slice 5b fix 1, M1), with the chain
                       worker's own when Resume ran it as another. -->
                  <span class="mono definition-ran">{attempt.definitionId}</span
                  >
                  {#if plannedDefinition(attempt) !== undefined}
                    <span class="planned mono"
                      >planned: {plannedDefinition(attempt)}</span
                    >
                  {/if}
                  ·
                {/if}
                <span class="mono"
                  >{pillWords(attempt.pill, app.harnesses)}</span
                >
                · {durationText(attempt.startedAt, attempt.endedAt ?? now)}
                {#if attempt.startedAutomatically === true}
                  · <span class="auto">started automatically</span>
                {/if}
                {#if attempt.resumedFrom !== null}
                  {@const from = intent.attemptList.find(
                    (each) => each.attemptId === attempt.resumedFrom,
                  )}
                  <!-- By its number, as the attempt list counts them (5a review 4 nit). -->
                  · resumed from {#if from === undefined}<span class="mono"
                      >{attempt.resumedFrom}</span
                    >{:else}attempt {from.number}{/if}
                {/if}
              </span>
            </div>
            {#if (attempt.folder ?? null) !== null}
              <!-- Where its session ran (goal port W1): its own folder in the target's. -->
              <p class="quiet folder-line">
                Folder <span class="mono folder">{attempt.folder}</span>
              </p>
            {/if}
            {#if attempt.conditions !== ""}
              <p class="quiet">Conditions: {attempt.conditions}</p>
            {/if}
            {#if attempt.stop !== null && attempt.stop.by === "planner"}
              <!-- A planner round's stop (slice 6c, H4g): its two words, and the message in full. -->
              <p class="quiet stop-line">
                Stopped by planner{attempt.stop.reason === null
                  ? ""
                  : ` · ${attempt.stop.reason}`}{attempt.stop.roundNumber ===
                  null || attempt.stop.roundNumber === undefined
                  ? ""
                  : ` — round ${String(attempt.stop.roundNumber)}`}, {whenText(
                  attempt.stop.at,
                )}. The chain moved on with its message. Its transcript stays.
              </p>
              {#if (attempt.stop.message ?? "") !== ""}
                <details class="fold stop-message">
                  <summary>Stop message to the worker</summary>
                  <p class="summary">{attempt.stop.message}</p>
                </details>
              {/if}
            {:else if attempt.stop !== null}
              <p class="quiet stop-line">
                Stopped by you{attempt.stop.atGoalAgentRequest === true
                  ? " at the goal agent's request"
                  : attempt.stop.reason === null
                    ? ""
                    : ` — “${attempt.stop.reason}”`}, {whenText(
                  attempt.stop.at,
                )}.
                <!-- A start that never ran has no transcript (5a review 4, L2). -->
                {#if attempt.startRefusal === null}Its transcript stays.{/if}
              </p>
              {#if attempt.stop.atGoalAgentRequest === true && (attempt.stop.goalAgentReason ?? "") !== ""}
                <!-- The goal agent's reason, on its own line (slice 6a fix 4, L5). -->
                <p class="quiet stop-reason">
                  Its reason: {attempt.stop.goalAgentReason}
                </p>
              {/if}
            {/if}
            {#if attempt.windDown != null && attempt.stop === null}
              {@const wind = attempt.windDown}
              <!-- Its goal's wind-down (slice 6d): when it was asked, and the message in full. -->
              <p class="quiet stop-line">
                {wind.why === "paused"
                  ? "The goal was paused"
                  : wind.why === "ended"
                    ? "The goal was ended"
                    : "The goal was completed"}: asked to wind down {whenText(
                  wind.at,
                )}{attempt.status === "running"
                  ? ". It is wrapping up."
                  : wind.forceStoppedAt !== null
                    ? `, force-stopped ${whenText(wind.forceStoppedAt)} when its window ran out.`
                    : (wind.end ?? null) === "server_stopped"
                      ? ". The server stopped while it wound down, before it answered."
                      : (wind.end ?? null) === "lost"
                        ? ". Its session ended while it wound down, before it answered."
                        : (wind.end ?? null) === "stopped"
                          ? ". It was stopped before it answered."
                          : ". It wrapped up in time."}
                <!-- Only a pause resumes it: an ended or completed goal starts nothing more. -->
                {#if attempt.status !== "running" && wind.why === "paused"}The
                  intent keeps its place for the next attempt.{/if}
              </p>
              {#if (wind.refused ?? null) !== null}
                <!-- The harness would not take the request (bug-forge B fix 1, L1). -->
                <p class="quiet stop-reason">
                  Its harness would not take the request: {wind.refused}
                </p>
              {/if}
              {#if wind.uncertainCall !== null}
                <!-- Every call in flight at the force-stop or the server's stop, one per line:
                     whether any took effect is unknown (bug-forge B fix 1, L2). -->
                <div class="quiet stop-reason uncertain-calls">
                  In flight when it was stopped, outcome unknown:
                  <ul>
                    {#each wind.uncertainCall.split("\n") as call, index (index)}
                      <li class="mono">{call}</li>
                    {/each}
                  </ul>
                </div>
              {:else if (wind.end ?? null) === "server_stopped" || (wind.end ?? null) === "lost"}
                <p class="quiet stop-reason">
                  Whether its last tool calls took effect is unknown.
                </p>
              {/if}
              {#if wind.message !== ""}
                <details class="fold stop-message">
                  <summary>Wind-down request to the worker</summary>
                  <p class="summary">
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
                <details class="fold">
                  <summary
                    >Handoff summary · written by Worker {(attempt.chainIndex ??
                      0) + 1} for the next worker</summary
                  >
                  <p class="summary">{attempt.handoff.summary}</p>
                </details>
              {:else if attempt.handoff.state === "pending"}
                <p class="quiet" role="status">
                  Writing its handoff summary for the next worker…
                </p>
              {:else if attempt.handoff.state === "missing"}
                <p class="quiet">
                  No handoff summary: {attempt.handoff.reason ??
                    "none was written"}. The next worker reads this attempt
                  itself.
                </p>
              {/if}
            {/if}
            {#if attempt.steers.length > 0}
              <details class="fold">
                <summary
                  >{attempt.steers.length === 1
                    ? "1 steer from the planner"
                    : `${String(attempt.steers.length)} steers from the planner`}</summary
                >
                <ul class="steers">
                  {#each attempt.steers as steer (steer.messageId)}
                    <li>
                      <span class="quiet"
                        >{steer.roundNumber === null
                          ? "A round"
                          : `Round ${String(steer.roundNumber)}`} · main agent · {whenText(
                          steer.deliveredAt,
                        )}</span
                      >
                      <p>{steer.message}</p>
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
                        message.goalSessionId}) · {whenText(
                        message.deliveredAt,
                      )}{message.critical
                        ? ` · critical, approved by you once${message.approvedAt === null ? "" : ` ${whenText(message.approvedAt)}`}`
                        : ""}</span
                    >
                    <p>{message.message}</p>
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
                          : "Critical message asked by the goal agent"} (session {request.sessionTitle ??
                        request.goalSessionId}) · {whenText(
                        request.requestedAt,
                      )} · {criticalOutcome(request)}</span
                    >
                    {#if request.message !== null}
                      <p>{request.message}</p>
                    {/if}
                    <p class="quiet">
                      {request.kind === "stop" ? "Reason" : "Why"}: {request.why}
                    </p>
                  </li>
                {/each}
              </ul>
            {/if}
            <div class="attempt-actions">
              {#if attempt.startRefusal === null}
                <!-- A start that never ran has no transcript (fix 3 nit). -->
                <Button
                  size="sm"
                  variant="quiet"
                  ariaLabel={`Transcript of attempt ${String(attempt.number)}`}
                  onclick={() =>
                    void app.loadTranscript(
                      app.viewTargetId,
                      attempt.attemptId,
                    )}
                >
                  Transcript
                </Button>
              {/if}
              {#if attempt.status === "running" && goalOpen}
                <Button
                  size="sm"
                  variant="neutral"
                  ariaLabel={`Stop worker: attempt ${String(attempt.number)}`}
                  onclick={() =>
                    app.openIntentDialog({
                      kind: "stop",
                      intentId: intent.intentId,
                      attemptId: attempt.attemptId,
                    })}
                >
                  Stop worker…
                </Button>
              {/if}
              {#if resumable?.attemptId === attempt.attemptId && goalRunning}
                <Button
                  size="sm"
                  variant="primary"
                  ariaLabel={`Resume in another worker: attempt ${String(attempt.number)}`}
                  onclick={() =>
                    app.openIntentDialog({
                      kind: "resume",
                      intentId: intent.intentId,
                      attemptId: attempt.attemptId,
                    })}
                >
                  Resume with Worker {resumeWorkerIndex(intent, attempt) + 1}…
                </Button>
              {/if}
            </div>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if transcriptHere}
    <TranscriptPanel {app} attemptId={app.transcriptAttemptId} />
  {/if}

  {#if observations.length > 0}
    <!-- Each observation with the assets it tested and used (goal port G1). -->
    <section>
      <h3>Observations</h3>
      <ol class="observations">
        {#each observations as observation (observation.observationId)}
          <li
            class="observation"
            id={`observation-${observation.observationId}`}
            tabindex="-1"
          >
            <div class="observation-head">
              <span class="mono">{observation.observationId}</span>
              <span class="quiet">{observation.outcome}</span>
              <span class="quiet">{attemptNumber(observation.attemptId)}</span>
            </div>
            <p class="claim">{observation.testedClaim}</p>
            <!-- The worker's own line under the claim (thin briefing fix 1, L3): what a
                 planner reads about it by default. Nothing for an older observation. -->
            {#if observation.resultLine !== null}
              <p class="result">
                <span class="quiet">Worker's result:</span>
                {observation.resultLine}
              </p>
            {/if}
            {#if observation.assets.length === 0}
              <p class="quiet">No assets linked.</p>
            {:else}
              <ul class="linked">
                {#each observation.assets as link (`${link.assetId}:${link.relation}`)}
                  <li>
                    <span class="quiet">{link.relation}</span>
                    <span class="mono">{link.identity}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if intent.history.length > 0}
    <section>
      <h3>History</h3>
      <ol class="history">
        {#each intent.history as line, index (index)}
          <li>
            <span class="who"
              >{line.who === "you"
                ? "You"
                : line.who === "planner"
                  ? "Planner"
                  : line.who === "goal_agent"
                    ? "Goal agent"
                    : "Agent loop"}</span
            >
            <span>{historyText(line, app.harnesses)}</span>
            <span class="quiet when">{whenText(line.at)}</span>
          </li>
        {/each}
      </ol>
    </section>
  {/if}
</div>

<style>
  .details {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 6px 0 4px;
  }
  h3 {
    margin: 0 0 6px;
    font: 600 11px/var(--lh-compact) var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  p {
    margin: 0;
    font-size: 13px;
    line-height: var(--lh-base);
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  /* A long server path wraps rather than widening the card (goal port W1). */
  .folder {
    overflow-wrap: anywhere;
  }
  .quiet {
    color: var(--text-muted);
    font-size: 12px;
  }
  /* Every call in flight when it was stopped, one per line (bug-forge B fix 1, L2). */
  .uncertain-calls ul {
    margin: 2px 0 0;
    padding-left: 16px;
  }
  .box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    font-size: 13px;
  }
  .box.completed_positive {
    border-color: var(--state-border-success);
  }
  .box.completed_inconclusive {
    border-color: var(--state-border-warning);
  }
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .workers {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .worker {
    display: grid;
    grid-template-columns: 22px minmax(0, 2fr) minmax(0, 1.4fr) auto;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
  }
  .worker.next .state {
    font-weight: 600;
  }
  .worker .why {
    grid-column: 2 / -1;
    color: var(--text-muted);
  }
  .number {
    color: var(--text-faint);
    font-variant-numeric: tabular-nums;
  }
  .pill-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .planned {
    color: var(--text-faint);
    font-size: 11px;
  }
  .definition-ran {
    color: var(--text-base);
    font-size: 11px;
  }
  .definition {
    color: var(--text-muted);
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  .from,
  .state {
    color: var(--text-muted);
  }
  .suggested {
    margin: 0 0 6px;
    color: var(--text-muted);
    font-size: 12px;
  }
  .attempts {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .observations {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .observation-head {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 12px;
  }
  .observation .claim {
    margin: 2px 0;
  }
  .observation .result {
    margin: 0 0 2px;
  }
  .linked {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 12px;
  }
  .linked li {
    display: flex;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .attempt:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .attempt {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
    font-size: 13px;
  }
  .state-chip {
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 99px;
    font: 530 11px/18px var(--font-sans);
  }
  /* Running is green, as every live running state is (bug-forge 6). */
  .state-chip.running {
    border-color: var(--running-border);
    background: var(--running-bg);
    color: var(--running-fg);
  }
  .state-chip.positive {
    border-color: var(--state-border-success);
    background: var(--state-bg-success);
    color: var(--state-fg-success);
  }
  .state-chip.inconclusive {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .fold summary {
    cursor: pointer;
    font-size: 12px;
    color: var(--text-muted);
  }
  .summary {
    margin-top: 6px;
    white-space: pre-wrap;
  }
  .steers {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
  }
  .attempt-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .history {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
  }
  .history li {
    display: grid;
    grid-template-columns: 90px minmax(0, 1fr) auto;
    gap: 8px;
  }
  .who {
    font-weight: 600;
  }
  .when {
    white-space: nowrap;
  }
</style>
