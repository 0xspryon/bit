<script lang="ts">
  /**
   * A goal's Overview tab (A9 H1, H1b, H1c): the landing tab.
   *
   * The goal's full title with Copy; then **Goal actions** — Mark as complete and End goal…
   * while it runs, or the record of how it finished once it has; then a summary of records,
   * not narration: the intents by status (zeros dimmed, never hidden, so the boxes never
   * move), the attempt and observation counts, and the most recent intents.
   *
   * **Ending is one-way and says what it does before it is confirmed (H1b).** It records that
   * the goal is over, closes the goal agent's session and stops new planner rounds; it does
   * not stop a run already going, which the dialog says rather than promising the design's
   * "the running worker finishes and stops" — this build has no such mechanism.
   *
   * Pause is a later slice, and so are Archive and Delete: none is drawn.
   */
  import type { IntentStatus } from "@bit/contracts";

  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";
  import Modal from "./Modal.svelte";
  import { IconCheck, IconFlag } from "../icons";
  import { goalTitle, intentStatusLabel, whenText } from "../goalFormat";
  import { pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let goal = $derived(app.openGoalView);
  let intents = $derived(
    app.intentsGoalId === app.openGoalId ? app.intents : [],
  );
  let recent = $derived(
    [...intents].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5),
  );

  const STATUSES: readonly IntentStatus[] = [
    "proposed",
    "open",
    "claimed",
    "answered",
    "abandoned",
  ];

  /** Who ended it, as the record's subject. */
  let endedBy = $derived(
    goal?.endedBy === "planner"
      ? "the planner"
      : goal?.endedBy === "goal_agent"
        ? "the goal agent"
        : "you",
  );

  /** "4 min", "2 h", "3 d": how long ago, compactly, for the recent list. */
  const ago = (at: number): string => {
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
    if (minutes < 1) return "now";
    if (minutes < 60) return `${String(minutes)} min`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${String(hours)} h`;
    return `${String(Math.round(hours / 24))} d`;
  };

  function openEnd(status: "met" | "abandoned"): void {
    app.openGoalEnd();
    app.goalEndStatus = status;
  }

  async function end(status: "met" | "abandoned"): Promise<void> {
    app.goalEndStatus = status;
    await app.endGoal();
  }

  let intentsPlace = $derived({
    kind: "goal" as const,
    targetId: app.viewTargetId,
    goalId: app.openGoalId,
    tab: "intents" as const,
  });
</script>

{#if goal !== undefined}
  {@const title = goalTitle(goal)}
  <div class="overview">
    <div class="title-row">
      <h1 class="title">{title}</h1>
      <CopyButton text={title} label="Copy the goal's title" />
    </div>
    {#if goal.name !== ""}
      <p class="objective">{goal.description}</p>
    {/if}

    <section aria-labelledby="goal-actions">
      <h2 id="goal-actions">Goal actions</h2>
      {#if goal.status === "active"}
        <div class="actions">
          <Button variant="outline" size="sm" onclick={() => openEnd("met")}>
            <IconCheck width="12" height="12" />
            Mark as complete
          </Button>
          <Button
            variant="outline"
            size="sm"
            onclick={() => openEnd("abandoned")}
          >
            <IconFlag width="12" height="12" />
            End goal…
          </Button>
        </div>
      {:else}
        <div class="record">
          {#if goal.status === "met"}
            <IconCheck width="13" height="13" />
          {:else}
            <IconFlag width="13" height="13" />
          {/if}
          <div class="record-text">
            <p class="record-head">
              {goal.status === "met" ? "Completed" : "Ended"} by {endedBy}
              {#if goal.endedAt !== null}· {whenText(goal.endedAt)}{/if}
            </p>
            <p class={["reason", (goal.endReason ?? "") === "" && "none"]}>
              {(goal.endReason ?? "") === ""
                ? "No reason was given."
                : `“${goal.endReason ?? ""}”`}
            </p>
          </div>
        </div>
        {#if app.goalEndDetail !== ""}
          <p class="hint" role="status">{app.goalEndDetail}</p>
        {/if}
      {/if}
    </section>

    <section aria-labelledby="goal-glance">
      <h2 id="goal-glance">At a glance</h2>
      <ul class="glance">
        {#each STATUSES as status (status)}
          {@const count = goal.intentStatus[status]}
          <li class={[count === 0 && "zero"]}>
            <span class="count">{count}</span>
            <span class="label">{intentStatusLabel(status)}</span>
          </li>
        {/each}
      </ul>
      <p class="totals">
        <span
          >{goal.counts.attempts}
          {goal.counts.attempts === 1 ? "attempt" : "attempts"}</span
        >
        <span
          >{goal.counts.observations}
          {goal.counts.observations === 1
            ? "observation"
            : "observations"}</span
        >
      </p>
    </section>

    <section aria-labelledby="goal-recent">
      <div class="recent-head">
        <h2 id="goal-recent">Recent intents</h2>
        <a
          href={pathOf(intentsPlace)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            app.showGoalTab("intents");
          }}>All intents</a
        >
      </div>
      {#if recent.length === 0}
        <p class="hint">
          No intents yet. A planner round adds them; so can you, on the Intents
          tab.
        </p>
      {:else}
        <ul class="recent">
          {#each recent as intent (intent.intentId)}
            <li>
              <span class={["state", intent.status]}>
                <span class="dot" aria-hidden="true"></span>
                {intentStatusLabel(intent.status)}
              </span>
              <span class="question">{intent.question}</span>
              <span class="when" title={whenText(intent.createdAt)}
                >{ago(intent.createdAt)}</span
              >
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>

  {#if app.goalEndOpen && goal.status === "active"}
    {@const ending = app.goalEndStatus === "abandoned"}
    <Modal
      title={ending ? "End this goal?" : "Mark this goal complete?"}
      onclose={() => app.cancelGoalEnd()}
    >
      {#snippet body()}
        <div class="dialog">
          <p class="quoted">{title}</p>
          {#if ending}
            <p>
              Ending is one-way. The goal agent's session closes and no new
              planner rounds start; a run already going keeps going until you
              stop it. The goal moves to <strong>Ended</strong> and keeps everything
              recorded so far. If it was achieved, mark it complete instead.
            </p>
          {:else}
            <p>
              Completing is one-way. The goal agent's session closes and no new
              planner rounds start; a run already going keeps going until you
              stop it. The goal moves to <strong>Completed</strong> and keeps everything
              recorded so far.
            </p>
          {/if}
          <label for="goal-end-reason">
            {ending ? "Why are you ending it?" : "What was established?"}
            <span class="optional">Optional</span>
          </label>
          <textarea
            id="goal-end-reason"
            rows="3"
            bind:value={app.goalEndReason}
            disabled={app.goalEnding}></textarea>
          <p class="hint">
            Shown with the date and your name wherever the goal is listed as {ending
              ? "Ended"
              : "Completed"}.
          </p>
          {#if app.goalEndDetail !== ""}
            <p class="error" role="alert">{app.goalEndDetail}</p>
          {/if}
        </div>
      {/snippet}
      {#snippet footer()}
        <Button
          variant="quiet"
          disabled={app.goalEnding}
          onclick={() => app.cancelGoalEnd()}
        >
          Cancel
        </Button>
        {#if ending}
          <Button
            variant="outline"
            disabled={app.goalEnding}
            onclick={() => void end("met")}
          >
            <IconCheck width="12" height="12" />
            Mark as complete instead
          </Button>
          <Button
            variant="danger"
            loading={app.goalEnding}
            onclick={() => void end("abandoned")}
          >
            <IconFlag width="12" height="12" />
            {app.goalEnding ? "Ending…" : "End goal"}
          </Button>
        {:else}
          <Button
            variant="primary"
            loading={app.goalEnding}
            onclick={() => void end("met")}
          >
            <IconCheck width="12" height="12" />
            {app.goalEnding ? "Completing…" : "Mark as complete"}
          </Button>
        {/if}
      {/snippet}
    </Modal>
  {/if}
{/if}

<style>
  .overview {
    display: flex;
    flex-direction: column;
    gap: 28px;
    max-width: 960px;
  }
  .title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
  }
  .title {
    margin: 0;
    max-width: 860px;
    color: var(--text-base);
    font: 600 18px/27px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .objective {
    margin: -16px 0 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    white-space: pre-wrap;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .record {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 14px 16px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-deep);
    color: var(--icon-base);
  }
  .record-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .record-head {
    margin: 0;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .reason {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .reason.none {
    color: var(--text-faint);
  }
  .glance {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    margin: 0;
    padding: 0;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    list-style: none;
  }
  .glance li {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 14px 16px;
    border-left: 1px solid var(--border-muted);
  }
  .glance li:first-child {
    border-left: 0;
  }
  .count {
    color: var(--text-base);
    font: 500 18px/24px var(--font-mono);
  }
  .glance .label {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .glance .zero .count,
  .glance .zero .label {
    color: var(--text-faint);
  }
  .totals {
    display: flex;
    gap: 16px;
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .recent-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .recent-head a {
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
  }
  .recent {
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border-muted);
    list-style: none;
  }
  .recent li {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr) auto;
    gap: 16px;
    align-items: center;
    min-height: 44px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border-muted);
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .state.proposed,
  .state.abandoned {
    color: var(--text-muted);
  }
  .dot {
    width: 6px;
    height: 6px;
    border: 1px solid var(--text-muted);
    border-radius: 50%;
  }
  .state.claimed .dot,
  .state.answered .dot {
    border-color: var(--text-base);
    background: var(--text-base);
  }
  .state.proposed .dot {
    border-style: dashed;
  }
  .question {
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .when {
    color: var(--text-faint);
    font: 400 11px/1 var(--font-mono);
  }
  .hint {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .dialog {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .dialog p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .dialog strong {
    color: var(--text-base);
  }
  .quoted {
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
    color: var(--text-base) !important;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .dialog label {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .optional {
    color: var(--text-faint);
    font-weight: 400;
  }
  textarea {
    width: 100%;
    padding: 10px 12px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    resize: vertical;
  }
  .error {
    color: var(--state-fg-danger) !important;
  }
</style>
