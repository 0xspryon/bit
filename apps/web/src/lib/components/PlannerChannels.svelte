<script lang="ts">
  /**
   * Overview's two planner channels (goal-loop slice 4b, A9 H1 and H1e).
   *
   * - **Questions from the planner** — whenever any exist. Open ones each with who asked,
   *   when, the answers the planner suggested and **Answer**, which sends the goal agent the
   *   question in Chat; it works the answer out with the operator and records the one they
   *   confirm. With none open the card is one line, "No open questions · N answered". The
   *   answered ones fold under "N answered": each with its answer, "confirmed by you", when,
   *   the chat it was settled in, and **Reopen**. A question holds nothing back.
   * - **Notes to the planner** — whenever any exist. Each with its chat, when it was sent,
   *   and its state: waiting for the next round, adopted → its intents, or declined with the
   *   planner's reason. Resolved ones fold under "N resolved". Nothing starts a round by
   *   itself yet, so a waiting note never promises one.
   */
  import { tick } from "svelte";

  import Button from "./Button.svelte";
  import { whenText } from "../goalFormat";
  import {
    WAITING_WORDS,
    noteAnchor,
    noteGroups,
    questionGroups,
  } from "../plannerChannels";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let channels = $derived(app.plannerChannels);
  let questions = $derived(questionGroups(channels?.questions ?? []));
  let notes = $derived(noteGroups(channels?.notes ?? []));
  let showAnswered = $state(false);
  let showResolved = $state(false);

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

  /** Answer, then focus on the goal chat's box, where the answer is worked out. */
  async function answer(questionId: string): Promise<void> {
    await app.answerPlannerQuestion(questionId);
    await tick();
    if (app.openGoalTab === "chat")
      document.getElementById("goal-message")?.focus();
  }

  /** An intent's question, for an adopted note's "→", or its id when it is not loaded. */
  function intentText(intentId: string): string {
    return (
      app.intents.find((intent) => intent.intentId === intentId)?.question ??
      intentId
    );
  }

  // A link asked for one note ("notes: #3", the chat's card): open its fold if it is
  // resolved, scroll to it and focus it, once.
  $effect(() => {
    const number = app.plannerNoteShown;
    if (number === 0 || channels === undefined) return;
    const note = channels.notes.find((each) => each.number === number);
    if (note === undefined) return;
    if (note.state !== "waiting") showResolved = true;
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
    <header>
      <h2 id="planner-questions">Questions from the planner</h2>
      {#if questions.open.length > 0}
        <span class="chip" data-tint="warning"
          >{questions.open.length} open</span
        >
        <span class="sub">The planner carries on while they wait</span>
      {:else}
        <span class="sub one-line"
          >No open questions · {questions.answered.length} answered</span
        >
      {/if}
      {#if questions.answered.length > 0}
        <span class="spacer"></span>
        <Button
          size="sm"
          variant="quiet"
          expanded={showAnswered}
          onclick={() => (showAnswered = !showAnswered)}
        >
          {showAnswered
            ? "Hide answered"
            : `${questions.answered.length} answered`}
        </Button>
      {/if}
    </header>

    {#each questions.open as question (question.questionId)}
      {@const busy = app.plannerQuestionBusy.includes(question.questionId)}
      {@const said = app.plannerQuestionDetail[question.questionId] ?? ""}
      <article class="item question">
        <p class="text">{question.question}</p>
        <p class="meta">
          Planner · round {question.roundNumber} · {whenText(question.askedAt)}
        </p>
        {#if question.why !== ""}
          <p class="why">Why it asks: {question.why}</p>
        {/if}
        {#if question.earlierAnswers.length > 0}
          <p class="meta">
            Reopened · answered before: “{question.earlierAnswers.at(-1)
              ?.answer}”
          </p>
        {/if}
        <div class="row">
          {#each question.suggestedAnswers as answer, index (index)}
            <span class="suggested">{answer}</span>
          {/each}
          <span class="spacer"></span>
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            ariaLabel={`Answer question ${String(question.number)}`}
            title="Opens the goal chat, where the goal agent works the answer out with you and records the one you confirm"
            onclick={() => void answer(question.questionId)}
          >
            Answer
          </Button>
        </div>
        {#if said !== ""}
          <p class="error" role="alert">{said}</p>
        {/if}
      </article>
    {/each}

    {#if showAnswered && questions.answered.length > 0}
      <p class="fold-head">Answered</p>
      {#each questions.answered as question (question.questionId)}
        {@const busy = app.plannerQuestionBusy.includes(question.questionId)}
        {@const said = app.plannerQuestionDetail[question.questionId] ?? ""}
        <article
          class={[
            "item",
            "answered",
            app.plannerQuestionAnswered === question.questionId && "just",
          ]}
        >
          <p class="text">{question.question}</p>
          <p class="meta">Planner · round {question.roundNumber}</p>
          {#if question.answer !== null}
            <p class="answer">{question.answer.answer}</p>
            <p class="meta">
              confirmed by you · {whenText(question.answer.answeredAt)} · via
              <button
                type="button"
                class="link"
                title={question.answer.harnessSessionId === null
                  ? "The goal chat"
                  : `The goal chat, session ${question.answer.harnessSessionId}`}
                onclick={() => app.showGoalTab("chat")}>goal chat</button
              >
            </p>
          {/if}
          {#if question.earlierAnswers.length > 0}
            <p class="meta">
              Reopened before; earlier answer: “{question.earlierAnswers.at(-1)
                ?.answer}”
            </p>
          {/if}
          <div class="row">
            <span class="spacer"></span>
            <Button
              size="sm"
              variant="outline"
              loading={busy}
              ariaLabel={`Reopen question ${String(question.number)}`}
              title="Open the question again; its answer is kept as an earlier one"
              onclick={() => void reopen(question.questionId, question.number)}
            >
              Reopen
            </Button>
          </div>
          {#if said !== ""}
            <p class="error" role="alert">{said}</p>
          {/if}
        </article>
      {/each}
    {/if}
  </section>
{/if}

{#if channels !== undefined && channels.notes.length > 0}
  <section class="channel" aria-labelledby="planner-notes">
    <header>
      <h2 id="planner-notes">Notes to the planner</h2>
      {#if notes.waiting.length > 0}
        <span class="chip">{notes.waiting.length} waiting</span>
      {/if}
      <span class="sub">Sent from Chat · the planner resolves each one</span>
      {#if notes.resolved.length > 0}
        <span class="spacer"></span>
        <Button
          size="sm"
          variant="quiet"
          expanded={showResolved}
          onclick={() => (showResolved = !showResolved)}
        >
          {showResolved ? "Hide resolved" : `${notes.resolved.length} resolved`}
        </Button>
      {/if}
    </header>
    {#each [...notes.waiting, ...(showResolved ? notes.resolved : [])] as note (note.noteId)}
      <article class="item note" id={noteAnchor(note.number)} tabindex="-1">
        <p class="text">
          <span class="number">#{note.number}</span>
          {note.text}
        </p>
        <p class="meta">
          From goal chat{note.harnessSessionId === null
            ? ""
            : ` (session ${note.harnessSessionId})`} · {whenText(note.sentAt)}
        </p>
        {#if note.resolution === null}
          <p class="state waiting">{WAITING_WORDS}</p>
        {:else if note.resolution.outcome === "adopted"}
          <p class="state adopted">Adopted →</p>
          <ul class="intents">
            {#each note.resolution.intentIds as intentId (intentId)}
              <li>{intentText(intentId)}</li>
            {/each}
          </ul>
          <p class="meta">
            round {note.resolution.roundNumber} · main agent{note.resolution
              .reason === ""
              ? ""
              : ` · ${note.resolution.reason}`}
          </p>
        {:else}
          <p class="state declined">Declined</p>
          <p class="meta">
            “{note.resolution.reason}” · round {note.resolution.roundNumber}
          </p>
        {/if}
      </article>
    {/each}
  </section>
{/if}
{#if app.plannerChannelsDetail !== ""}
  <p class="error" role="status">{app.plannerChannelsDetail}</p>
{/if}

<style>
  .channel {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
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
  .chip {
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 600 10px/var(--lh-tight) var(--font-sans);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  .chip[data-tint="warning"] {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .item {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
  }
  .item.question {
    border-color: var(--state-border-warning);
  }
  .item.just {
    border-color: var(--border-focus);
    box-shadow: 0 0 0 1px var(--border-focus);
  }
  .item:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .text {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/19px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .number {
    margin-right: 6px;
    color: var(--text-muted);
    font: 600 12px/19px var(--font-mono);
  }
  .meta,
  .why {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .answer {
    margin: 0;
    color: var(--text-base);
    font: 600 13px/19px var(--font-sans);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .suggested {
    padding: 2px 8px;
    border: 1px solid var(--border-base);
    border-radius: 999px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .fold-head {
    margin: 4px 0 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
  }
  .state {
    margin: 0;
    font: 600 12px/16px var(--font-sans);
  }
  .state.waiting {
    color: var(--text-muted);
  }
  .state.adopted {
    color: var(--state-fg-success, var(--text-base));
  }
  .state.declined {
    color: var(--text-base);
  }
  .intents {
    margin: 0;
    padding-left: 18px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-link, var(--text-base));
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
