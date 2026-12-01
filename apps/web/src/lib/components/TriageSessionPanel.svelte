<script lang="ts">
  /**
   * One triager session, to read and not to message (findings loop F4, A7 E9): what bit asked it to check, the
   * requests it read, its reasoning and its verdict — with a way back to the list and a link
   * to the worker attempt whose positive it checked.
   *
   * Opened from its row on Agent sessions and drawn in the list's place. There is no box: a
   * triager judges one claim and ends, and nothing can be said to it. The transcript is the
   * mount a worker attempt's uses (`readOnlyChat`), over the replay the server read from the
   * harness; a harness that no longer holds the session leaves the verdict and the claim,
   * which bit keeps.
   *
   * **"Read-only" is not said of the session** (F4 review 1, M1): the operator cannot
   * message it, but whether the triager itself could only read is the harness's — true on
   * Claude Code, not on Pi — so a session that ran on a harness that does not confine a
   * check says so under its header, in the words goal settings uses beside the pill.
   */
  import {
    MAX_TRIAGE_DISMISSALS,
    TRIAGE_CAUSE_LABELS,
    type TriageSessionView,
    triageClaimName,
  } from "@bit/contracts";

  import { triagerUnconfinedWarning } from "@bit/prompts";

  import type { App } from "../app.svelte";
  import { modelNameIn } from "../modelNames";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import { IconAngleLeft } from "../icons";
  import Banner from "./Banner.svelte";
  import ChatShell from "./ChatShell.svelte";

  let { app }: { app: App } = $props();

  let view = $derived<TriageSessionView | undefined>(app.triage.session);
  let runId = $derived(app.triage.sessionRunId);
  let running = $derived(view !== undefined && view.run.endedAt === null);
  /** Said when the harness this check ran on does not confine it; absent on Claude Code. */
  let unconfined = $derived(
    view === undefined
      ? undefined
      : triagerUnconfinedWarning(
          // The driver the run recorded (F4 review 2, N2), so a check on an instance
          // that has since been removed still says it was not confined.
          view.run.driver ??
            app.harnesses.find(
              (instance) => instance.instanceId === view.run.instanceId,
            )?.driver,
        ),
  );

  /** The verdict, in the agent's own word. */
  let verdict = $derived.by(() => {
    if (view === undefined) return "";
    const { run, triage } = view;
    if (run.endedAt === null) return "Checking";
    if (run.verdict === "valid") return "Valid";
    if (run.verdict === "dismissed")
      return triage.dismissal === null
        ? "Dismissed"
        : `Dismissed · ${String(triage.dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)}`;
    return `Couldn't check${run.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[run.cause].toLowerCase()}`}`;
  });
  let tone = $derived(
    view === undefined || view.run.endedAt === null
      ? "quiet"
      : view.run.verdict === "valid"
        ? "valid"
        : view.run.verdict === "dismissed"
          ? "dismissed"
          : "unchecked",
  );

  /** The attempt it checked: where the header links back to. */
  let attemptPlace = $derived<Place | undefined>(
    view === undefined
      ? undefined
      : view.triage.goalId !== null
        ? {
            kind: "goal",
            targetId: app.viewTargetId,
            goalId: view.triage.goalId,
            tab: "intents",
            intent: view.triage.intentId,
            attempt: view.triage.attemptId,
          }
        : {
            kind: "attempt",
            targetId: app.viewTargetId,
            attemptId: view.triage.attemptId,
          },
  );

  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    app.triage.closeSession();
    void applyPlace(app, place);
  };

  const WORDS = {
    working: "The triager is checking.",
    copyReply: "Copy the triager's reply",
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
        // Its own replay only: a check session narrates on no live subject of this page.
        live: [],
        conversationId: runId,
        routeOf: (item) => item.attemptId ?? null,
        working: running,
        agent: "triager",
      }),
    label: "Triager session",
    empty: () =>
      view === undefined
        ? app.triage.sessionDetail !== ""
          ? app.triage.sessionDetail
          : "Reading this check session…"
        : view.narration.note,
    // No box (A7 E9): a triager judges one claim and ends.
    closed: "Triager sessions can't be messaged",
    turn: () => ({ working: running, background: false, stopping: false }),
    words: WORDS,
    footer: () => ({
      agent: "Triager",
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

<div class="check" data-run={runId}>
  <header class="check-head">
    <button class="back" onclick={() => app.triage.closeSession()}>
      <IconAngleLeft width="11" height="11" />
      Agent sessions
    </button>
    {#if view !== undefined}
      <h2 class="check-title">
        Triage · {triageClaimName(view.triage)}
      </h2>
      <span class="chip kind">Triager</span>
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
  {#if app.triage.sessionDetail !== "" && view === undefined}
    <div class="check-notice">
      <Banner tone="danger">{app.triage.sessionDetail}</Banner>
    </div>
  {:else if view !== undefined}
    <!-- What bit asked it to check: the claim and the requests it cites, as bit holds them. -->
    <section class="asked" aria-label="What it checked">
      <p class="asked-label">From bit · what to check</p>
      <p class="claim">{view.triage.testedClaim}</p>
      <p class="result">{view.triage.resultLine}</p>
      <ul class="cited" aria-label="Cited requests">
        {#each view.triage.requests as request (request.caidoId + request.kind)}
          <li>
            <span class="mono req">{request.caidoId}</span>
            <span class="req-kind">{request.kind}</span>
            {#if request.whyNotReplayed !== null}
              <span class="req-why">{request.whyNotReplayed}</span>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
    {#if view.run.endedAt !== null}
      <!-- The verdict as the one card: the triager's own words. -->
      <section class={["verdict-card", tone]} aria-label="Verdict">
        <p class="verdict-word">{verdict}</p>
        {#if view.run.reason !== null}
          <p class="verdict-reason">{view.run.reason}</p>
        {/if}
      </section>
    {/if}
    <div class="check-chat">
      {#key runId}
        <ChatShell session={session as never} id="triage-session" floating />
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
