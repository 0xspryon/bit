<script lang="ts">
  /**
   * A goal's Overview tab (A9 H1, H1b): the goal's full title with Copy, then **Goal
   * actions** — Pause or Resume, Mark as complete, End goal…, and Archive and Delete drawn
   * disabled — or, once the goal is over, the record of how it finished; then the planner's
   * (round goaldef: under the title, how the goal ends — "Ends on a finding" and each ending
   * criterion that is set; and on a planner's close, what it rests on)
   * questions and the notes sent to it (slice 4b); then At a glance and Recent intent
   * changes (slice 5b, `GoalGlance`).
   *
   * **Pause** (slice 6d, bug-forge B): no new planner rounds and no new attempts, and every
   * running worker and the round in flight are asked to wrap up, then force-stopped when
   * their window runs out (five minutes); then their sessions are ended. While that runs the
   * actions say so: "Pausing · 2 agents winding down · 4:12 left" (A9 H1). Goal-agent chats
   * are never ended.
   *
   * **Ending is one-way and says what it does before it is confirmed (H1b).** The same
   * wind-down, then the goal is over. The dialog says what stops, what is kept, and that the
   * goal chat stays open (the operator's decision, over A9's text).
   */
  import When from "./When.svelte";
  import {
    GOAL_RULED_OUT_WORDS,
    GOAL_PAUSER_WORDS,
    goalIsOpen,
    goalNeverStarted,
    type GoalOperatorEndStatus,
  } from "@bit/contracts";

  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";
  import Modal from "./Modal.svelte";
  import DecidedForYou from "./DecidedForYou.svelte";
  import GoalGlance from "./GoalGlance.svelte";
  import GoalYolo from "./GoalYolo.svelte";
  import ConstraintRule from "./ConstraintRule.svelte";
  import LinkedText from "./LinkedText.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import PlannerChannels from "./PlannerChannels.svelte";
  import {
    IconArchive,
    IconCheck,
    IconFlag,
    IconPause,
    IconPlay,
    IconTrash,
  } from "../icons";
  import {
    endBasisLines,
    goalDefinitionRows,
    goalTitle,
    statusLabel,
    windDownLine,
  } from "../goalFormat";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let goal = $derived(app.openGoalView);

  /** The clock the wind-down's time left is read against: ticks only while one runs. */
  let now = $state(Date.now());
  let windingDown = $derived(goal?.windDown != null);
  $effect(() => {
    if (!windingDown) return;
    let cancel = (): void => undefined;
    const tick = (): void => {
      now = Date.now();
      cancel = app.countdown.after(1000, tick);
    };
    tick();
    return () => cancel();
  });

  /** Who recorded the ending, as the record's subject. */
  let endedBy = $derived(
    goal?.endedBy === "planner"
      ? "the planner"
      : goal?.endedBy === "goal_agent"
        ? "the goal agent"
        : "you",
  );

  /**
   * The planner out of ideas on a running goal (round goaldef): its newest round settled
   * `no_useful_next_action`, which ends nothing by itself.
   */
  let stalled = $derived.by(() => {
    const round = app.latestPlanRound;
    if (goal?.status !== "running" || round === undefined) return undefined;
    if (round.status !== "settled") return undefined;
    if (round.disposition !== "no_useful_next_action") return undefined;
    const toward =
      round.nothingNew === true && round.notMetAfter !== null
        ? ` (${String(round.nothingNewStreak)} of ${String(round.notMetAfter)} rounds toward Not met)`
        : "";
    return `The planner is out of ideas: round ${String(round.number)} found nothing worth doing${toward}. Steer it from the chat, send it a note, or end the goal.`;
  });

  function openEnd(status: GoalOperatorEndStatus): void {
    app.openGoalEnd();
    app.goalEndStatus = status;
  }

  async function end(status: GoalOperatorEndStatus): Promise<void> {
    app.goalEndStatus = status;
    await app.endGoal();
  }
</script>

{#if goal !== undefined}
  {@const title = goalTitle(goal)}
  {@const open = goalIsOpen(goal.status)}
  <div class="overview">
    <div class="title-row">
      <h1 class="title">{title}</h1>
      <CopyButton text={title} label="Copy the goal's title" words="Copy" />
    </div>

    <!-- How the goal ends (round goaldef; UAT items 5 and 7): an empty criterion is left out. -->
    <dl class="definition" aria-label="How this goal ends">
      {#each goalDefinitionRows(goal) as row (row.label)}
        <div>
          <dt>{row.label}</dt>
          <dd>{row.text}</dd>
        </div>
      {/each}
    </dl>

    {#if goal.status === "paused" && goal.pausedByPlanner !== undefined}
      <!-- An agent that plans it paused it (A26 S7): who, when, why. Resume is below. -->
      {@const pause = goal.pausedByPlanner}
      <div class="record paused-by" data-part="paused-by">
        <IconPause width="13" height="13" />
        <div class="record-text">
          <p class="record-head">
            Paused by {GOAL_PAUSER_WORDS[pause.agent]}
          </p>
          <p class="basis">
            <PlaceLink
              {app}
              place={{
                kind: "goal",
                targetId: app.viewTargetId,
                goalId: goal.goalId,
                tab: "planner",
                round: pause.roundId,
              }}>Round {pause.roundNumber}</PlaceLink
            >
            · <When at={pause.at} />
          </p>
          <p class="reason">
            <LinkedText {app} text={pause.reason} goalId={goal.goalId} />
          </p>
          {#if pause.constraint !== null}
            <p class="reason" data-part="constraint">
              Constraint <ConstraintRule {app} constraint={pause.constraint} />
            </p>
          {/if}
        </div>
      </div>
    {/if}

    <section aria-labelledby="goal-actions">
      <h2 id="goal-actions">Goal actions</h2>
      {#if open}
        <div class="actions">
          {#if goal.status === "paused"}
            <!-- Start on a goal that has never run: every goal is created paused (bug-forge 5). -->
            {@const start = goalNeverStarted(goal)}
            <Button
              variant={start ? "outline" : "primary"}
              size="sm"
              loading={app.goalPausing.includes(goal.goalId)}
              title={start
                ? "Start: planner rounds and attempts may start"
                : "Resume: new planner rounds and attempts may start again"}
              onclick={() => void app.pauseGoal(goal.goalId, false)}
            >
              <IconPlay width="11" height="11" />
              {start ? "Start" : "Resume"}
            </Button>
          {:else}
            <Button
              variant="outline"
              size="sm"
              loading={app.goalPausing.includes(goal.goalId)}
              title="Pause: no new planner rounds or attempts start until you resume, and what runs is asked to wrap up"
              onclick={() => void app.pauseGoal(goal.goalId, true)}
            >
              <IconPause width="11" height="11" />
              Pause
            </Button>
          {/if}
          <Button
            variant="outline"
            size="sm"
            onclick={() => openEnd("completed_met")}
          >
            <IconCheck width="12" height="12" />
            Mark as complete
          </Button>
          <Button variant="outline" size="sm" onclick={() => openEnd("ended")}>
            <IconFlag width="12" height="12" />
            End goal…
          </Button>
          <span class="divider" aria-hidden="true"></span>
          <Button
            variant="outline"
            size="sm"
            unavailable="Not available yet"
            title="Archive goal · not available yet"
          >
            <IconArchive width="12" height="12" />
            Archive
          </Button>
          <Button
            variant="outline"
            size="sm"
            unavailable="Not available yet"
            title="Delete goal · not available yet"
          >
            <IconTrash width="12" height="12" />
            Delete
          </Button>
        </div>
        {#if goal.windDown != null}
          <!-- The wind-down (slice 6d, A9 H1): what still runs, and until when at the latest. -->
          <p class="wind-down" role="status">
            {windDownLine(goal.windDown, now, goal.status)}
          </p>
        {/if}
        {#if goalNeverStarted(goal)}
          <p class="hint">
            Not started: no planner rounds or attempts run until you start it.
          </p>
        {:else if goal.status === "paused"}
          <!-- Said from what is happening (bug-forge B fix 1, N2): the wind-down's own
               line above carries its real deadline. -->
          <p class="hint">
            {#if goal.windDown != null}
              Paused: no new planner rounds or attempts start. Its running
              workers and planner stage were asked to wrap up, and are stopped
              when their time runs out; the goal chat stays open.
            {:else}
              Paused: no new planner rounds or attempts start. Resume carries on
              the work the pause held; the goal chat stays open.
            {/if}
          </p>
        {/if}
        {#if app.goalPauseDetail !== ""}
          <p class="hint" role="status">{app.goalPauseDetail}</p>
        {/if}
        {#if stalled !== undefined}
          <!-- The planner is out of ideas (round goaldef): said here, since that never
               ends the goal by itself until the rounds in a row run out. -->
          <p class="wind-down" role="status">{stalled}</p>
        {/if}
      {:else}
        <div class="record">
          {#if goal.status === "completed_met"}
            <IconCheck width="13" height="13" />
          {:else}
            <IconFlag width="13" height="13" />
          {/if}
          <div class="record-text">
            <p class="record-head">
              {#if goal.endBasis?.kind === "ruled_out" && goal.endedInRound !== null}
                <!-- The planner's confident no (round goaldef). -->
                {GOAL_RULED_OUT_WORDS} · recorded by the planner · round {goal
                  .endedInRound.number}
              {:else if goal.endedBy === "planner" && goal.endedInRound !== null && goal.status === "completed_not_met"}
                Not met · by the planner after {goal.endedInRound
                  .nothingNewRounds ?? 0}
                {goal.endedInRound.nothingNewRounds === 1
                  ? "round"
                  : "rounds in a row"} with nothing new · round {goal
                  .endedInRound.number}
              {:else if goal.endedBy === "planner" && goal.endedInRound !== null}
                {goal.status === "completed_met"
                  ? "Met"
                  : statusLabel(goal.status)} · recorded by the planner · round {goal
                  .endedInRound.number}
              {:else if goal.status === "completed_met"}
                <!-- A9 H1c: "Met · marked complete by you". -->
                Met · marked complete by {endedBy}
              {:else if goal.status === "ended"}
                Ended by {endedBy}
              {:else}
                {statusLabel(goal.status)} · recorded by {endedBy}
              {/if}
              {#if goal.endedAt !== null}· <When at={goal.endedAt} />{/if}
            </p>
            <p class={["reason", (goal.endReason ?? "") === "" && "none"]}>
              {(goal.endReason ?? "") === ""
                ? "No reason was given."
                : `“${goal.endReason ?? ""}”`}
            </p>
            <!-- What the planner's close rests on (round goaldef). -->
            {#each endBasisLines(goal) as line (line)}
              <p class="basis">{line}</p>
            {/each}
            {#if goal.endedBy === "planner" && goal.endedInRound !== null}
              <p class="hint">
                — Main agent, round {goal.endedInRound.number}. Its rounds are
                on the Planner tab.
              </p>
            {/if}
          </div>
        </div>
        <!-- A9 H1c: Archive and Delete stay under the record, not built yet. -->
        <div class="actions">
          <Button
            variant="outline"
            size="sm"
            unavailable="Not available yet"
            title="Archive goal · not available yet"
          >
            <IconArchive width="12" height="12" />
            Archive
          </Button>
          <Button
            variant="outline"
            size="sm"
            unavailable="Not available yet"
            title="Delete goal · not available yet"
          >
            <IconTrash width="12" height="12" />
            Delete
          </Button>
        </div>
        {#if goal.windDown != null}
          <p class="wind-down" role="status">
            {windDownLine(goal.windDown, now, goal.status)}
          </p>
        {/if}
        {#if app.goalEndDetail !== ""}
          <p class="hint" role="status">{app.goalEndDetail}</p>
        {/if}
      {/if}
    </section>

    <!-- YOLO mode and what was decided for you in it (round yolo1). -->
    {#if open}<GoalYolo {app} {goal} />{/if}
    <DecidedForYou {app} />

    <!-- Questions from the planner and Notes to the planner (goal-loop slice 4b, H1). -->
    <PlannerChannels {app} />

    <!-- At a glance and Recent intent changes (goal-loop slice 5b, H1). -->
    <GoalGlance {app} />
  </div>

  {#if app.goalEndOpen && open}
    {@const ending = app.goalEndStatus === "ended"}
    <Modal
      title={ending ? "End this goal?" : "Mark this goal complete?"}
      onclose={() => app.cancelGoalEnd()}
      refusal={app.goalEndDetail}
    >
      {#snippet body()}
        <div class="dialog">
          <p class="quoted">{title}</p>
          {#if ending}
            <p>
              Ending is one-way. No new rounds start. Running workers and
              planner stages get 5 minutes to wrap up, then every worker and
              planner session is ended; your goal-agent chats stay open. The
              goal becomes <strong>Ended by operator</strong> and keeps everything
              recorded so far. If it was achieved, mark it complete instead.
            </p>
          {:else}
            <p>
              Completing is one-way. No new rounds start. Running workers and
              planner stages get 5 minutes to wrap up, then every worker and
              planner session is ended; your goal-agent chats stay open. The
              goal becomes <strong>Completed · Met</strong> and keeps everything recorded
              so far.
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
            Shown with the date wherever the goal is listed as {ending
              ? "Ended by operator"
              : "Completed · Met"}.
          </p>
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
            onclick={() => void end("completed_met")}
          >
            <IconCheck width="12" height="12" />
            Mark as complete instead
          </Button>
          <Button
            variant="danger"
            loading={app.goalEnding}
            onclick={() => void end("ended")}
          >
            <IconFlag width="12" height="12" />
            {app.goalEnding ? "Ending…" : "End goal"}
          </Button>
        {:else}
          <Button
            variant="primary"
            loading={app.goalEnding}
            onclick={() => void end("completed_met")}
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
    gap: 24px;
    max-width: 960px;
  }
  .title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
  }
  .title {
    flex: 1;
    min-width: 0;
    margin: 0;
    color: var(--text-base);
    font: 530 18px/27px var(--font-sans);
    letter-spacing: -0.005em;
    text-wrap: pretty;
    overflow-wrap: anywhere;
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
    align-items: center;
    gap: 8px;
  }
  /* A9 H1's goal actions: 32px, the label in the text colour, a rule before the two not
     built yet, which are drawn faint. */
  .actions :global(.btn) {
    min-height: 32px;
    padding: 0 11px;
    gap: 7px;
    border-radius: 6px;
    font: 500 12px/16px var(--font-sans);
  }
  .actions :global(.btn:not(.primary)) {
    border-color: var(--border-base);
    color: var(--text-base);
  }
  .actions :global(.btn[aria-disabled="true"]) {
    border-color: var(--border-muted);
    color: var(--text-faint);
    opacity: 0.45;
  }
  .divider {
    width: 1px;
    height: 20px;
    margin: 0 4px;
    background: var(--border-base);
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
  /* It waits for the operator: the warning tone. */
  .record.paused-by {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .paused-by .record-head {
    color: var(--state-fg-warning);
  }
  .paused-by .reason {
    color: var(--text-base);
  }
  /* A long reason must not squeeze the icon away. */
  .record > :global(svg) {
    flex: none;
    margin-top: 3px;
  }
  .record-text {
    display: flex;
    min-width: 0;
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
  .basis {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
    overflow-wrap: anywhere;
  }
  /* How the goal ends, under its title: label over text, one entry per row. */
  .definition {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: -8px 0 0;
  }
  .definition div {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .definition dt {
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .definition dd {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .hint {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  /* The wind-down in progress (slice 6d): a state line, in the warning tone. */
  .wind-down {
    margin: 0;
    color: var(--state-fg-warning);
    font: 500 12px/16px var(--font-sans);
    font-variant-numeric: tabular-nums;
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
</style>
