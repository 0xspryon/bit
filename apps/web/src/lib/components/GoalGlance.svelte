<script lang="ts">
  /**
   * Overview's **At a glance** and **Recent intent changes** (goal-loop slice 5b, A9 H1).
   *
   * A count per intent status that exists today — every box always drawn, a zero dimmed, so
   * the boxes never move — then the totals of attempts and observations, then the intents
   * whose status changed last: the status pill, the question, the time since (the exact time
   * in its `title`), each opening that intent on the Intents tab, and All intents.
   *
   * **One source.** `app.goalGlanceView` is the server's `goalGlance` on opening, and the same
   * derivation over the Intents tab's own list each time the live feed has it read again, so
   * Overview and the Intents tab never disagree (`App.loadIntents`). Left out until they
   * exist: "Waiting for quota" (slice 7) and the finding count.
   */
  import { GLANCE_STATUSES, type IntentStatus } from "@bit/contracts";

  import {
    hasUnknownOutcome,
    intentStatusLabel,
    parkedLabel,
    reconciledLine,
    recoveryWords,
    unknownOutcomeLine,
    whenText,
  } from "../goalFormat";
  import { IconWarning } from "../icons";
  import { pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let glance = $derived(app.goalGlanceView);

  /** A box's label: the outcome alone, as H1 writes it ("Positive", not "Completed · …"). */
  const boxLabel = (status: IntentStatus): string =>
    status === "completed_positive"
      ? "Positive"
      : status === "completed_inconclusive"
        ? "Inconclusive"
        : status === "completed_negative"
          ? "Negative"
          : intentStatusLabel(status);

  /** The clock relative times are read against, moved once a minute. */
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => {
      now = Date.now();
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  });
  /** "now", "4 min", "3 h", "2 d": H1's short relative time. */
  const since = (at: number): string => {
    const minutes = Math.floor(Math.max(0, now - at) / 60_000);
    if (minutes < 1) return "now";
    if (minutes < 60) return `${String(minutes)} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${String(hours)} h`;
    return `${String(Math.floor(hours / 24))} d`;
  };

  let intentsHref = $derived(
    pathOf({
      kind: "goal",
      targetId: app.viewTargetId,
      goalId: app.openGoalId,
      tab: "intents",
    }),
  );
  /** One intent on the Intents tab, so a new tab lands on it (slice 5b fix 1, L7). */
  const intentHref = (intentId: string): string =>
    pathOf({
      kind: "goal",
      targetId: app.viewTargetId,
      goalId: app.openGoalId,
      tab: "intents",
      intent: intentId,
    });
  /**
   * H1's plain mark for a status (fix 1, H1 nit): a small glyph before the word, never a
   * pill. Decoration only — the word says it.
   */
  const MARK: Readonly<Record<IntentStatus, string>> = {
    proposed: "◌",
    open: "○",
    claimed: "●",
    completed_positive: "+",
    completed_inconclusive: "?",
    completed_negative: "−",
    closed_by_planner: "⊘",
    rejected: "×",
  };
  const plural = (count: number, one: string, many: string): string =>
    count === 1 ? one : many;

  /*
   * What needs a look after a server stop or restart (bug-forge C1 fix 1, M1): the notices
   * the records bar carried, on the goal they are about. The count is the server's
   * (`unknownOutcomes`); the intents are this goal's list, once it is read.
   */
  let goal = $derived(app.openGoalView);
  let intents = $derived(
    app.intentsGoalId === app.openGoalId && app.openGoalId !== ""
      ? app.intents
      : [],
  );
  let unknown = $derived(intents.filter(hasUnknownOutcome));
  let unknownCount = $derived(
    Math.max(goal?.unknownOutcomes ?? 0, unknown.length),
  );
  /** Startup recovery's other verdicts on this goal's attempts: settled, or still running. */
  let reconciled = $derived(
    app.liveRecoveries.filter(
      (recovery) =>
        recovery.goalId === app.openGoalId && recovery.status !== "uncertain",
    ),
  );
  const recoveryOf = (attemptId: string | undefined) =>
    attemptId === undefined
      ? undefined
      : app.liveRecoveries.find((recovery) => recovery.attemptId === attemptId);
  /** An attempt on the Intents tab, its intent open and it in view. */
  const attemptHref = (intentId: string, attemptId: string): string =>
    pathOf({
      kind: "goal",
      targetId: app.viewTargetId,
      goalId: app.openGoalId,
      tab: "intents",
      intent: intentId,
      attempt: attemptId,
    });
  const attemptLabel = (intentId: string, attemptId: string): string => {
    const found = intents
      .find((intent) => intent.intentId === intentId)
      ?.attemptList.find((attempt) => attempt.attemptId === attemptId);
    return found === undefined
      ? "An attempt"
      : `Attempt ${String(found.number)}`;
  };
  const questionOf = (intentId: string): string =>
    intents.find((intent) => intent.intentId === intentId)?.question ?? "";
</script>

{#if unknownCount > 0 || reconciled.length > 0}
  <section class="check" aria-labelledby="goal-check">
    {#if unknownCount > 0}
      <h2 id="goal-check" class="warn">
        <IconWarning width="12" height="12" />
        {unknownOutcomeLine(unknownCount)}
      </h2>
      <p class="hint">
        bit could not learn how their last attempts ended: the server stopped
        while they ran, or a stop could not be confirmed. Resume each with a
        worker, or Reopen it.
      </p>
      {#if unknown.length > 0}
        <ol class="changes">
          {#each unknown as intent (intent.intentId)}
            {@const last = intent.attemptList.at(-1)}
            {@const recovery = recoveryOf(last?.attemptId)}
            <li>
              <a
                class="check-row"
                href={attemptHref(intent.intentId, last?.attemptId ?? "")}
                onclick={(event) => {
                  if (!routedInApp(event)) return;
                  event.preventDefault();
                  app.showIntent(intent.intentId, undefined, last?.attemptId);
                }}
              >
                <span class="question">{intent.question}</span>
                <span class="said"
                  >Attempt {last?.number ?? ""}{recovery === undefined
                    ? " · outcome unknown"
                    : ` · ${recoveryWords(recovery, false)}`}</span
                >
              </a>
            </li>
          {/each}
        </ol>
      {/if}
    {/if}
    {#if reconciled.length > 0}
      <h2 id={unknownCount > 0 ? undefined : "goal-check"}>
        {reconciledLine(reconciled.length)}
      </h2>
      <ol class="changes">
        {#each reconciled as recovery (recovery.attemptId)}
          <li>
            <a
              class="check-row"
              href={attemptHref(recovery.intentId, recovery.attemptId)}
              onclick={(event) => {
                if (!routedInApp(event)) return;
                event.preventDefault();
                app.showIntent(
                  recovery.intentId,
                  undefined,
                  recovery.attemptId,
                );
              }}
            >
              <span class="question">{questionOf(recovery.intentId)}</span>
              <span class="said"
                >{attemptLabel(recovery.intentId, recovery.attemptId)} · {recoveryWords(
                  recovery,
                  false,
                )}</span
              >
            </a>
          </li>
        {/each}
      </ol>
    {/if}
  </section>
{/if}

<section class="glance" aria-labelledby="goal-glance">
  <h2 id="goal-glance">At a glance</h2>
  {#if glance === undefined}
    <p class="hint" role="status">Counting this goal's intents…</p>
  {:else}
    <ul class="boxes" aria-label="Intents by status">
      {#each GLANCE_STATUSES as status (status)}
        {@const count = glance.counts[status]}
        <li class={["box", status, count === 0 && "zero"]}>
          <span class="count">{count}</span>
          <span class="label">{boxLabel(status)}</span>
        </li>
      {/each}
    </ul>
    <p class="totals">
      <span
        ><strong>{glance.attempts}</strong>
        {plural(glance.attempts, "attempt", "attempts")}</span
      >
      <span
        ><strong>{glance.observations}</strong>
        {plural(glance.observations, "observation", "observations")}</span
      >
    </p>
  {/if}
</section>

<section class="recent" aria-labelledby="goal-recent">
  <div class="recent-head">
    <h2 id="goal-recent">Recent intent changes</h2>
    <a
      class="all"
      href={intentsHref}
      onclick={(event) => {
        if (!routedInApp(event)) return;
        event.preventDefault();
        app.showAllIntents();
      }}>All intents</a
    >
  </div>
  {#if glance !== undefined && glance.recent.length === 0}
    <p class="hint">No intent yet: the planner adds them as it plans.</p>
  {:else if glance !== undefined}
    <ol class="changes">
      {#each glance.recent as change (change.intentId)}
        <li>
          <a
            class="change"
            href={intentHref(change.intentId)}
            onclick={(event) => {
              if (!routedInApp(event)) return;
              event.preventDefault();
              app.showIntent(change.intentId);
            }}
          >
            {#if change.parked !== undefined}
              <!-- Its worker is parked on a report (findings loop F6c): claimed, and
                   nothing of it runs — the Intents tab's words, a pause for a mark, no
                   pulse. It wraps: the words are longer than a status. -->
              <span class="status parked" data-parked={change.parked.with}>
                <span class="mark" aria-hidden="true">‖</span>
                {parkedLabel(change.parked)}
              </span>
            {:else}
              <span class={["status", change.status]}>
                <span
                  class={["mark", change.status === "claimed" && "pulse"]}
                  aria-hidden="true">{MARK[change.status]}</span
                >
                {intentStatusLabel(change.status)}
              </span>
            {/if}
            <span class="question">{change.question}</span>
            <time
              class="when"
              datetime={new Date(change.changedAt).toISOString()}
              title={whenText(change.changedAt)}>{since(change.changedAt)}</time
            >
          </a>
        </li>
      {/each}
    </ol>
  {/if}
</section>

<style>
  section {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .glance {
    container-type: inline-size;
  }
  h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .hint {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  /* One row of equal boxes, as H1 draws them; at tablet width they wrap in fours. */
  .boxes {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    list-style: none;
  }
  .box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding: 12px 12px 14px;
    border-left: 1px solid var(--border-base);
  }
  .box:first-child {
    border-left: 0;
  }
  .count {
    color: var(--text-base);
    font: 600 20px/24px var(--font-sans);
    font-variant-numeric: tabular-nums;
  }
  .label {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .box.completed_positive:not(.zero) .count {
    color: var(--state-fg-success);
  }
  .box.completed_inconclusive:not(.zero) .count {
    color: var(--state-fg-warning);
  }
  .box.claimed:not(.zero) .count {
    color: var(--state-fg-info);
  }
  /* A zero is dimmed, never hidden: the boxes keep their places. */
  .box.zero .count,
  .box.zero .label {
    color: var(--text-faint);
  }
  @container (max-width: 760px) {
    .boxes {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    .box:nth-child(4n + 1) {
      border-left: 0;
    }
    .box:nth-child(n + 5) {
      border-top: 1px solid var(--border-base);
    }
  }
  .totals {
    display: flex;
    flex-wrap: wrap;
    gap: 18px;
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .totals strong {
    color: var(--text-base);
    font-weight: 600;
  }
  .recent-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  .all {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .all:hover {
    color: var(--text-base);
  }
  .changes {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .changes li + li {
    border-top: 1px solid var(--border-muted);
  }
  .change {
    display: grid;
    grid-template-columns: 170px minmax(0, 1fr) auto;
    gap: 16px;
    align-items: center;
    padding: 10px 12px;
    border-radius: 6px;
    color: inherit;
    text-decoration: none;
  }
  .change:hover {
    background: var(--overlay-hover);
  }
  .change:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .question {
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .when {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    white-space: nowrap;
  }
  .status {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    color: var(--text-base);
    font: 500 12px/18px var(--font-sans);
    white-space: nowrap;
  }
  .mark {
    display: inline-block;
    width: 12px;
    color: var(--text-muted);
    text-align: center;
  }
  .status.claimed .mark {
    color: var(--state-fg-info);
  }
  .status.parked {
    white-space: normal;
  }
  .status.parked .mark {
    flex: none;
    color: var(--state-fg-warning);
  }
  .status.completed_positive .mark {
    color: var(--state-fg-success);
  }
  .status.completed_inconclusive .mark {
    color: var(--state-fg-warning);
  }
  .status.proposed,
  .status.closed_by_planner,
  .status.rejected,
  .status.completed_negative {
    color: var(--text-muted);
  }
  .pulse {
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.3;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
    }
  }
  /* After a server stop or restart (M1): what needs a look, above the counts. */
  .check {
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
  }
  .check h2 {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .check h2.warn {
    color: var(--state-fg-warning);
  }
  .check-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 8px;
    border-radius: 6px;
    color: inherit;
    text-decoration: none;
  }
  .check-row:hover {
    background: var(--overlay-hover);
  }
  .check-row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .said {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
</style>
