<script lang="ts">
  /**
   * Overview's two planner channels (goal-loop slice 4b, A9 H1 and H1e).
   *
   * - **Questions from the planner** — whenever any exist, as one bordered list. Open ones
   *   each with who asked, when, the answers the planner suggested and **Answer**, which
   *   sends the goal agent the question in Chat; it works the answer out with the operator
   *   and records the one they confirm — and **Dismiss** (round uata), for one that became
   *   moot: it is no longer asked and nothing is recorded as its answer. A plain message in
   *   the goal chat that answers one is recorded by the goal agent too. With none open the
   *   header is one line, "No open questions · N answered". The settled ones fold under
   *   "N answered · M dismissed": an answered one with its answer, "your answer", when, the
   *   chat it was settled in, and **Reopen**; a dismissed one with "dismissed by you". A
   *   question holds nothing back.
   * - **Notes to the planner** — whenever any exist. Each with its chat (by title), when it
   *   was sent, and its state on the right — the shared words of `noteState` (fix 1, M1), so
   *   Overview and the chat's card never disagree: waiting (with "start one with Plan next"
   *   only while the goal runs), being resolved in a running round, adopted → its intents,
   *   declined with the planner's reason, done by the butler, or never acted on when the goal
   *   ended (ST3c, items 16 and 17). Resolved
   *   ones fold under "N resolved".
   *
   * Times are relative ("2 h ago"), the exact time in the element's title.
   */
  import {
    DECIDING_AGENT_WORDS,
    type PlannerQuestionAnswerView,
  } from "@bit/contracts";
  import { tick } from "svelte";

  import Button from "./Button.svelte";
  import {
    IconAngleDown,
    IconCheck,
    IconClose,
    IconComment,
    IconHelp,
  } from "../icons";
  import { whenText } from "../goalFormat";
  import {
    agoText,
    noteAnchor,
    noteGroups,
    questionGroups,
    settledQuestionsText,
  } from "../plannerChannels";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let channels = $derived(app.plannerChannels);
  /** Whether the goal still runs or is paused: an ended goal's questions take no answer. */
  let goalOpen = $derived(
    app.openGoalView === undefined ||
      app.openGoalView.status === "running" ||
      app.openGoalView.status === "paused",
  );
  let questions = $derived(questionGroups(channels?.questions ?? []));
  /** The fold's count: the answered and the dismissed ones, in words. */
  let settledText = $derived(
    settledQuestionsText(questions.answered.length, questions.dismissed.length),
  );
  let notes = $derived(noteGroups(channels?.notes ?? []));
  let showAnswered = $state(false);
  let showResolved = $state(false);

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
  const ago = (at: number): string => agoText(at, now);

  /** Whose answer it is: yours, or an agent's in YOLO mode (round yolo1). */
  const answeredBy = (answer: PlannerQuestionAnswerView): string =>
    answer.confirmedBy === "operator"
      ? "your answer"
      : `answered by the ${DECIDING_AGENT_WORDS[answer.confirmedBy]} of round ${String(answer.roundNumber ?? "?")}, for you`;
  /** Who dropped a question: an agent's decision that still stands, else you. */
  const droppedBy = (questionId: string): string => {
    const made = app.yolo.decisions.find(
      (each) =>
        each.kind === "planner_question" &&
        each.subjectId === questionId &&
        each.decision === "decline" &&
        each.overruledAt === null,
    );
    return made === undefined
      ? "dismissed by you"
      : `dropped by the ${DECIDING_AGENT_WORDS[made.agent]}, for you`;
  };

  /** A chat as the design names it: by its title, else "goal chat" — never a session id. */
  const chatName = (title: string | null): string =>
    title === null ? "goal chat" : `goal chat “${title}”`;

  /**
   * Reopen, then focus on the reopened question's Answer: its Reopen button went with the
   * fold's entry, which would drop focus to the page.
   */
  async function reopen(questionId: string, number: number): Promise<void> {
    await app.reopenPlannerQuestion(questionId);
    await tick();
    document
      .querySelector<HTMLElement>(
        `[aria-label="Answer question ${String(number)}"]`,
      )
      ?.focus();
  }

  /**
   * Dismiss, then focus on the section's heading: the row and its buttons are gone, which
   * would drop focus to the page.
   */
  async function dismiss(questionId: string): Promise<void> {
    await app.dismissPlannerQuestion(questionId);
    await tick();
    if (!questions.open.some((question) => question.questionId === questionId))
      document.getElementById("planner-questions")?.focus();
  }

  /** Answer, then focus on the goal chat's box, where the answer is worked out. */
  async function answer(questionId: string): Promise<void> {
    await app.answerPlannerQuestion(questionId);
    await tick();
    if (app.openGoalTab === "chat")
      document.getElementById("goal-message")?.focus();
  }

  // A link asked for one note ("notes: #3", the chat's card): open its fold if it is
  // resolved, scroll to it and focus it, once.
  $effect(() => {
    const number = app.plannerNoteShown;
    if (number === 0 || channels === undefined) return;
    const note = channels.notes.find((each) => each.number === number);
    if (note === undefined) return;
    if (note.state !== "waiting" && note.state !== "goal_ended")
      showResolved = true;
    void tick().then(() => {
      const entry = document.getElementById(noteAnchor(number));
      entry?.scrollIntoView({ block: "center" });
      entry?.focus();
      app.plannerNoteShown = 0;
    });
  });
</script>

{#if channels !== undefined && channels.questions.length > 0}
  <section class="channel" aria-labelledby="planner-questions">
    <header class="head">
      <IconHelp width="13" height="13" aria-hidden="true" />
      <h2 id="planner-questions" tabindex="-1">Questions from the planner</h2>
      {#if questions.open.length > 0}
        <span class="chip" data-tint="warning"
          >{questions.open.length} open</span
        >
        <span class="spacer"></span>
        {#if goalOpen && app.openGoalView?.yolo !== undefined}
          <!-- YOLO mode (round yolo1): the next round answers or drops them. -->
          <span class="sub"
            >YOLO mode: the next round decides what you do not answer</span
          >
        {:else if goalOpen}
          <span class="sub">The planner carries on while they wait</span>
        {:else}
          <span class="sub"
            >The goal has ended; nothing will read an answer</span
          >
        {/if}
      {:else}
        <span class="sub one-line"
          >No open questions{settledText === ""
            ? ""
            : ` · ${settledText}`}</span
        >
        <span class="spacer"></span>
      {/if}
      {#if settledText !== ""}
        <Button
          size="sm"
          variant="quiet"
          expanded={showAnswered}
          onclick={() => (showAnswered = !showAnswered)}
        >
          <span class="fold"
            >{showAnswered
              ? questions.dismissed.length === 0
                ? "Hide answered"
                : "Hide settled"
              : settledText}<span
              class={["chevron", showAnswered && "open"]}
              aria-hidden="true"><IconAngleDown width="11" height="11" /></span
            ></span
          >
        </Button>
      {/if}
    </header>

    <ul class="rows">
      {#each questions.open as question (question.questionId)}
        {@const busy = app.plannerQuestionBusy.includes(question.questionId)}
        {@const said = app.plannerQuestionDetail[question.questionId] ?? ""}
        <li class="row question">
          <div class="main">
            <p class="text">{question.question}</p>
            <p class="meta">
              <span class="mono"
                >Planner · round {question.roundNumber} ·
                <time title={whenText(question.askedAt)}
                  >{ago(question.askedAt)}</time
                ></span
              >
              {#each question.suggestedAnswers as suggested, index (index)}
                <span class="suggested">{suggested}</span>
              {/each}
            </p>
            {#if question.why !== ""}
              <p class="why">Why it asks: {question.why}</p>
            {/if}
            {#if question.earlierAnswers.length > 0}
              <p class="why">
                Reopened · answered before: “{question.earlierAnswers.at(-1)
                  ?.answer}”
              </p>
            {/if}
            {#if said !== ""}
              <p class="error" role="alert">{said}</p>
            {/if}
          </div>
          <div class="side">
            <!-- An ended goal's open question takes no answer (slice 4b nits). -->
            {#if goalOpen}
              <Button
                size="sm"
                variant="outline"
                loading={busy}
                ariaLabel={`Answer question ${String(question.number)}`}
                title="Opens the goal chat, where the goal agent works the answer out with you and records the one you confirm. A plain message in the goal chat that answers it is recorded too."
                onclick={() => void answer(question.questionId)}
              >
                Answer
              </Button>
            {/if}
            <!-- Dismiss (round uata): for a question that became moot, on an ended goal too. -->
            <Button
              size="sm"
              variant="quiet"
              disabled={busy}
              ariaLabel={`Dismiss question ${String(question.number)}`}
              title="This question no longer matters: stop asking it. Nothing is recorded as its answer, and the planner may ask it again."
              onclick={() => void dismiss(question.questionId)}
            >
              Dismiss
            </Button>
          </div>
        </li>
      {/each}

      {#if showAnswered && questions.answered.length > 0}
        <li class="group-head" aria-hidden="true">Answered</li>
        {#each questions.answered as question (question.questionId)}
          {@const busy = app.plannerQuestionBusy.includes(question.questionId)}
          {@const said = app.plannerQuestionDetail[question.questionId] ?? ""}
          <li
            class={[
              "row",
              "answered",
              app.plannerQuestionAnswered === question.questionId && "just",
            ]}
          >
            <div class="main">
              <p class="text">{question.question}</p>
              <p class="meta">
                <span class="mono">Planner · round {question.roundNumber}</span>
              </p>
              {#if question.answer !== null}
                <p class="answer">{question.answer.answer}</p>
                <p class="meta">
                  {answeredBy(question.answer)} ·
                  <time title={whenText(question.answer.answeredAt)}
                    >{ago(question.answer.answeredAt)}</time
                  >
                  {#if question.answer.confirmedBy === "operator"}
                    · via
                    <button
                      type="button"
                      class="link"
                      onclick={() => app.showGoalTab("chat")}
                      >{chatName(question.answer.chatTitle)}</button
                    >
                  {/if}
                </p>
              {/if}
              {#if said !== ""}
                <p class="error" role="alert">{said}</p>
              {/if}
            </div>
            <div class="side">
              <Button
                size="sm"
                variant="quiet"
                loading={busy}
                ariaLabel={`Reopen question ${String(question.number)}`}
                title="Open the question again; its answer is kept as an earlier one"
                onclick={() =>
                  void reopen(question.questionId, question.number)}
              >
                Reopen
              </Button>
            </div>
          </li>
        {/each}
      {/if}

      {#if showAnswered && questions.dismissed.length > 0}
        <li class="group-head" aria-hidden="true">Dismissed</li>
        {#each questions.dismissed as question (question.questionId)}
          <li class="row answered">
            <div class="main">
              <p class="text">{question.question}</p>
              <p class="meta">
                <span class="mono">Planner · round {question.roundNumber}</span>
                · {droppedBy(question.questionId)}: no longer asked, no answer
                recorded
              </p>
            </div>
          </li>
        {/each}
      {/if}
    </ul>
  </section>
{/if}

{#if channels !== undefined && channels.notes.length > 0}
  <section class="channel" aria-labelledby="planner-notes">
    <header class="head">
      <IconComment width="13" height="13" aria-hidden="true" />
      <h2 id="planner-notes">Notes to the planner</h2>
      {#if notes.waiting.length > 0}
        <!-- On a goal that is over, nothing waits any more: they were never acted on. -->
        <span class="chip"
          >{notes.waiting.length}
          {app.openGoalView === undefined ||
          app.openGoalView.status === "running" ||
          app.openGoalView.status === "paused"
            ? "waiting"
            : "never acted on"}</span
        >
      {/if}
      <span class="spacer"></span>
      <span class="sub">Sent from Chat · the planner resolves each one</span>
      {#if notes.resolved.length > 0}
        <Button
          size="sm"
          variant="quiet"
          expanded={showResolved}
          onclick={() => (showResolved = !showResolved)}
        >
          <span class="fold"
            >{showResolved
              ? "Hide resolved"
              : `${notes.resolved.length} resolved`}<span
              class={["chevron", showResolved && "open"]}
              aria-hidden="true"><IconAngleDown width="11" height="11" /></span
            ></span
          >
        </Button>
      {/if}
    </header>
    <ul class="rows">
      {#each notes.waiting as note (note.noteId)}
        {@render noteRow(note.number)}
      {/each}
      {#if showResolved && notes.resolved.length > 0}
        <li class="group-head" aria-hidden="true">Resolved</li>
        {#each notes.resolved as note (note.noteId)}
          {@render noteRow(note.number)}
        {/each}
      {/if}
    </ul>
  </section>
{/if}
{#if app.plannerChannelsDetail !== ""}
  <p class="error" role="status">{app.plannerChannelsDetail}</p>
{/if}

{#snippet noteRow(number: number)}
  {@const found = app.plannerNote(number)}
  {#if found !== undefined}
    {@const note = found.view}
    {@const state = found.state}
    <li class="row note" id={noteAnchor(note.number)} tabindex="-1">
      <span class="number mono">#{note.number}</span>
      <div class="main">
        <p class="text">{note.text}</p>
        <p class="meta">
          From {chatName(note.chatTitle)} ·
          <time title={whenText(note.sentAt)}>{ago(note.sentAt)}</time>
        </p>
      </div>
      <!-- The state is dropped while the channels' latest read failed (slice 4b L3). -->
      <div class="side state-side" hidden={app.plannerChannelsStale}>
        <span class="pill" data-tone={state.tone}>
          {#if state.tone === "adopted"}<IconCheck
              width="11"
              height="11"
              aria-hidden="true"
            />{:else if state.tone === "declined"}<IconClose
              width="11"
              height="11"
              aria-hidden="true"
            />{/if}{state.pill}{state.tone === "adopted" ? " →" : ""}
        </span>
        {#if state.tone === "adopted"}
          <ul class="intents">
            {#each found.intents as intent, index (index)}
              <li class="mono" title={intent}>{intent}</li>
            {/each}
          </ul>
        {/if}
        {#if state.tone === "declined" && note.resolution !== null}
          <p class="detail">
            “{note.resolution.reason}” · round {note.resolution.roundNumber}
          </p>
        {:else if note.resolution !== null}
          <p class="detail">
            round {note.resolution.roundNumber} · {note.resolution.outcome ===
            "done"
              ? "butler"
              : "main agent"}
          </p>
        {:else if state.detail !== ""}
          <p class="detail">{state.detail}</p>
        {/if}
      </div>
    </li>
  {/if}
{/snippet}

<style>
  .channel {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
  }
  /* A9 H1's card head: 40px on the deep background, the icon, the title, the count. */
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-height: 40px;
    padding: 4px 10px 4px 14px;
    box-sizing: border-box;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-deep);
    color: var(--icon-muted);
  }
  h2 {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .sub {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .one-line {
    color: var(--text-base);
  }
  .spacer {
    flex: 1;
  }
  .fold {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .chevron {
    display: inline-flex;
  }
  .chevron.open {
    transform: rotate(180deg);
  }
  /* A9 H1: the count beside the heading, plain mono; open questions in warning. */
  .chip {
    color: var(--text-muted);
    font: 500 12px/16px var(--font-mono);
    white-space: nowrap;
  }
  .chip[data-tint="warning"] {
    color: var(--state-fg-warning);
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 14px;
  }
  .row + .row,
  .group-head + .row {
    border-top: 1px solid var(--border-base);
  }
  .row.just {
    box-shadow: inset 2px 0 0 var(--border-focus);
  }
  .row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .group-head {
    padding: 6px 14px;
    border-top: 1px solid var(--border-base);
    background: var(--bg-deep);
    color: var(--text-faint);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .side {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    flex-shrink: 0;
  }
  .state-side {
    flex: 0 1 42%;
    min-width: 0;
    text-align: right;
  }
  .number {
    flex-shrink: 0;
    width: 22px;
    color: var(--text-faint);
    font-size: 11px;
    line-height: 19px;
  }
  .text {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/19px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .meta,
  .why,
  .detail {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .detail {
    justify-content: flex-end;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .answer {
    margin: 0;
    color: var(--text-base);
    font: 600 13px/19px var(--font-sans);
  }
  .suggested {
    padding: 0 6px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-sm);
    color: var(--text-base);
    font: 400 11px/18px var(--font-sans);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border: 1px solid var(--border-base);
    border-radius: 999px;
    color: var(--text-base);
    font: 600 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .pill[data-tone="waiting"],
  .pill[data-tone="ended"] {
    color: var(--text-muted);
  }
  .pill[data-tone="running"] {
    border-color: var(--running-border);
    color: var(--running-fg);
  }
  .pill[data-tone="adopted"] {
    border: 0;
    color: var(--state-fg-success, var(--text-base));
  }
  .pill[data-tone="declined"] {
    border: 0;
  }
  .intents {
    /* A flex item's min-width is its content's by default: the nowrap lines would set it. */
    min-width: 0;
    max-width: 100%;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--text-base);
    font-size: 11px;
    line-height: 16px;
  }
  .intents li {
    overflow: hidden;
    max-width: 100%;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: inherit;
    text-decoration: underline;
    cursor: pointer;
  }
  .link:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .error {
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
</style>
