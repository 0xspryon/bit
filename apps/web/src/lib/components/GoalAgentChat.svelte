<script lang="ts">
  /**
   * The goal conversation: tell the agent what you want, watch it work, steer the planner.
   *
   * **The surface an operator actually opens**, and the only one on this page with a box to
   * type in: a planner round's prompt is not the operator's to write (the Planner tab shows
   * each stage's message read-only), but the goal agent is *who the operator is talking
   * to*. It is a {@link Chat} with its own separator, count, footnote and composer.
   *
   * ## What it is honest about, because nothing here is stored
   *
   * Not one word of this conversation is persisted (the goal and planner flow's decisions
   * 14 and 15). Three consequences are on screen rather than in a comment:
   *
   * - **The replayed block is labelled as the harness's copy**, which it may delete. That
   *   is `Chat`'s rendering of {@link RoundProse}, and the sentence comes from the server.
   * - **What you have typed in this tab is this tab's.** `chat.ts` mints those rows
   *   locally; a reload loses them and the harness's own copy brings them back as `user`
   *   entries. They are marked `activity`, which is the truth: not part of the record.
   * - **A restart ends a conversation.** The server says so on the turn that opens a new
   *   one, and {@link App.goalSessionNote} is where that sentence goes — above the
   *   composer, where the operator is looking, rather than in a toast that disappears.
   *
   * ## Operator and agent are distinguishable without colour
   *
   * A row's own label says which it is — "You" on a minted turn, "Reply" on the agent's
   * narration — and {@link ChatItem} carries the record/activity marker as a word. The
   * composer's own strip is the only colour on this surface and it is the submit button,
   * which is the same `--bg-inverse` every primary action in this app uses. Nothing here
   * relies on a hue to tell two speakers apart.
   */
  import { goalIsOpen } from "@bit/contracts";

  import Button from "./Button.svelte";
  import Chat from "./Chat.svelte";
  import ComposerTray from "./ComposerTray.svelte";
  import ContextMeter from "./ContextMeter.svelte";
  import ErrorDialog from "./ErrorDialog.svelte";
  import GoalSessionPicker from "./GoalSessionPicker.svelte";
  import QuestionDock from "./QuestionDock.svelte";
  import { tick } from "svelte";
  import { composing } from "../composing";
  import { setNoteContext } from "../plannerChannels";
  import type { ChatQuestion } from "../chatShell";
  import { IconArrowUp, IconPlus } from "../icons";
  import { setAttachmentLoader } from "../attachmentFiles";
  import { panelFileDrop, filesOfPaste } from "../composerFiles.svelte";
  import { whenText } from "../goalFormat";
  import { connectionNote, goalUsageScope, type MeterFact } from "../chat";
  import type { App } from "../app.svelte";
  import { provenanceModelIn } from "../modelNames";

  let { app }: { app: App } = $props();

  let groups = $derived(app.goalConversationChat.groups);
  let goal = $derived(app.openGoalView);
  /**
   * Whether the goal will take a message at all.
   *
   * An ended goal's agent has no authority left: every write it made would be refused by
   * the store, and the server refuses to open a conversation on one. So the composer goes
   * away rather than submitting into a refusal — and the sentence that replaces it says
   * which, because a box that is simply gone is a question.
   */
  let goalOpen = $derived(goal === undefined || goalIsOpen(goal.status));
  /**
   * An ended goal-agent session takes no message either (slice 6a): the picker ended it, so
   * its credential is gone. New session, or another session, is where to talk.
   */
  let sessionEnded = $derived(
    !app.goalNewSession && app.goalChatSessionView?.state === "ended",
  );
  let active = $derived(goalOpen && !sessionEnded && !app.goalSessionMissing);
  /**
   * Words, or files: a message of files alone is let through to Send, which refuses it in
   * the dialog with the reason (A6 U13) rather than leaving the arrow dead without one.
   */
  let canSend = $derived(
    active &&
      (app.goalMessage.trim() !== "" || app.goalFiles.items.length > 0) &&
      !app.goalSending,
  );

  // Attachment chips in this chat's turns ask this target's server for their files.
  setAttachmentLoader((path) => app.loadUploadedFile(path));
  // A note card's state and its "Overview" link (goal-loop slice 4b; fix 1, M1): the state is
  // the goal's channels' as they stand now.
  setNoteContext({
    open: (number) => app.showPlannerNote(number),
    // No state while the channels' latest read failed: the card says nothing rather than
    // a state that may no longer be true (slice 4b L3).
    note: (number) =>
      app.plannerChannelsStale ? undefined : app.plannerNote(number),
  });

  /**
   * The question the goal agent waits on, in A7-Q's dock (goal-loop slice 4b): drawn in the
   * composer's slot while it waits — "Send this note to the planner?", an answer's
   * confirmation. Esc dismisses it (the agent is told the operator declined) and gives the
   * box back. Edit first on a note puts the note in the box (`App.answerGoalQuestion`).
   * V2(slice 6): the goal chat moves onto the shared shell, which brings the importer's
   * re-check of a dismissal the harness did not answer.
   */
  let question = $derived<ChatQuestion | undefined>(
    app.goalQuestion === undefined || !active
      ? undefined
      : {
          pending: app.goalQuestion,
          asker: "The goal agent",
          busy: app.goalQuestionBusy,
          answer: (answers) => void app.answerGoalQuestion(answers),
          dismiss: () => void app.dismissGoalQuestion(),
          refusal: app.goalQuestionRefusal,
          dismissRefusal: () => app.dismissGoalQuestionRefusal(),
        },
  );
  let dock = $state<ReturnType<typeof QuestionDock> | undefined>(undefined);
  let dockArea = $state<HTMLElement | undefined>(undefined);
  /** Whether focus was in the dock, so the box takes it back when the dock goes. */
  let dockHadFocus = false;
  let questionId = $derived(question?.pending.questionId);
  $effect(() => {
    const id = questionId;
    if (id === undefined) {
      if (dockHadFocus) {
        dockHadFocus = false;
        void tick().then(() =>
          document.getElementById("goal-message")?.focus(),
        );
      }
      return;
    }
    // A question arriving takes focus only from the box or from nowhere, never from
    // elsewhere on the page the operator is using.
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active.id === "goal-message"
    )
      void tick().then(() => dock?.focus());
  });
  function onDockKey(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented || composing(event))
      return;
    event.preventDefault();
    question?.dismiss?.();
  }

  /** True while files are dragged over the composer, which says it will take them. */
  let dropping = $state(false);
  const fileDrop = panelFileDrop({
    accepting: () => active,
    take: (files) => app.goalFiles.add(files),
    dropping: (over) => (dropping = over),
  });
  /** The `+`, which focus returns to when an intake refusal's dialog closes. */
  let attachButton = $state<HTMLButtonElement | undefined>(undefined);
  /**
   * The sentence about the read itself, kept apart from a conversation saying it has no
   * prose.
   *
   * {@link App.goalConversationDetail} is only set when no server answered or the server
   * refused the request outright. A conversation the harness has forgotten is a
   * *successful* read and says so on its own separator, which is why that case never
   * reaches here.
   */
  /**
   * The conversation's read failing, or else the server's connection to its narration being
   * down (U13 review 5), as an alert over the thread.
   */
  let detail = $derived(
    app.goalConversationDetail !== ""
      ? app.goalConversationDetail
      : goal === undefined
        ? ""
        : connectionNote(
            app.liveConnection[
              goalUsageScope(app.goalChatSession ?? goal.goalId)
            ],
          ),
  );

  /**
   * What the context panel can say about this conversation, and only what it can.
   *
   * The session comes from the replay — which is also the thing that says whether this
   * process still holds it — and the harness and model come from the last turn this tab
   * sent, because that is the only answer that names them (`app.goalAgentRuntime`). A
   * conversation this tab has only *read* therefore shows its session and not its model,
   * which is the honest state: the model behind somebody else's session is not knowable
   * from here, and the harness's default is not an answer to it.
   */
  let meterFacts = $derived<readonly MeterFact[]>([
    ...(app.goalConversation?.harnessSessionId == null
      ? []
      : [
          {
            term: "Session",
            value: app.goalConversation.harnessSessionId,
          },
        ]),
    ...(app.goalAgentRuntime === undefined
      ? []
      : [
          { term: "Harness", value: app.goalAgentRuntime.instanceId },
          {
            term: "Model",
            value: provenanceModelIn(
              app.harnesses,
              app.goalAgentRuntime.instanceId,
              app.goalAgentRuntime.providerId,
              app.goalAgentRuntime.modelId,
            ),
          },
        ]),
    /*
     * The brief's "message counts", with the value saying what it counts.
     *
     * The harness's **replayed** copy, which is the only count this application has: not a
     * word of the conversation is stored (rulings 4 and decision 14), so nothing knows how
     * many turns it really had — only how many the harness still holds. The operator's own
     * unreplayed turns are deliberately not added in: they are this tab's, they are gone on
     * a reload, and a single number covering both would be a count of two different things.
     */
    ...(app.goalConversation === undefined
      ? []
      : [
          {
            term: "Replayed",
            value: `${String(app.goalConversation.items.length)} ${
              app.goalConversation.items.length === 1 ? "item" : "items"
            } held by the harness${
              app.goalConversation.truncated ? ", shortened" : ""
            }`,
          },
        ]),
  ]);

  function submit(event: Event): void {
    event.preventDefault();
    if (!canSend) return;
    void app.sendGoalMessage();
  }

  /**
   * The file input behind the `+`: a native file control cannot be opened without a real
   * `<input>`, so it is visually hidden and stays in the accessibility tree with its label.
   *
   * **Cleared as soon as it has handed its files over.** A file input does not fire `change`
   * when the same file is picked twice in a row, so an operator who removed a file from the
   * tray and picked it again would otherwise get nothing.
   */
  let picker = $state<HTMLInputElement | undefined>(undefined);

  function chosen(
    event: Event & { currentTarget: EventTarget & HTMLInputElement },
  ): void {
    const files = [...(event.currentTarget.files ?? [])];
    event.currentTarget.value = "";
    app.goalFiles.add(files);
  }

  /** A paste of files alone attaches them; a paste with text in it is a paste of the text. */
  function onpaste(event: ClipboardEvent): void {
    const files = filesOfPaste(event);
    if (files.length === 0) return;
    event.preventDefault();
    app.goalFiles.add(files);
  }

  /**
   * Enter sends; Shift+Enter is a newline.
   *
   * The convention every chat composer uses, and the reason it is worth the handler: a
   * multi-line directive is the normal case here — the agent is told to say things in full
   * sentences — so a textarea that could not take a newline would be the wrong control, and
   * one that needed the mouse to send would be the wrong habit.
   */
  function onkeydown(event: KeyboardEvent): void {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (!canSend) return;
    void app.sendGoalMessage();
  }
</script>

<!--
  A drag of files anywhere over the conversation is its own (U13 review 1): dropped on the
  box or beside it, the files go into the tray, and never into a `file://` tab. The wrapper
  takes no box of its own (`display: contents`); events still bubble through it.
-->
<div
  class="drop-area"
  ondragover={fileDrop.ondragover}
  ondragleave={fileDrop.ondragleave}
  ondrop={fileDrop.ondrop}
  role="presentation"
>
  <!-- The session picker above the transcript (A9 H2b, goal-loop slice 6a). -->
  <div class="session-bar">
    <GoalSessionPicker {app} disabled={!goalOpen} />
  </div>
  <Chat
    label="Goal conversation"
    {groups}
    floating
    composerResting={question === undefined &&
      app.goalMessage.split("\n").length <= 3}
    readonly={!active}
    count={app.goalTurns.length === 0
      ? ""
      : `${String(app.goalTurns.length)} sent from this tab`}
    note={app.goalSessionNote}
    {detail}
    empty={app.goalNewSession
      ? "A new session starts empty, but the goal agent still has the goal, its intents and the briefing; only the conversation is fresh."
      : "Nobody has talked to this goal's agent yet. Say what you want investigated and it will steer the planner; it cannot create intents itself."}
  >
    {#snippet separator(group)}
      <!--
      The heading. Everything in it is a fact the server stated: which session this is, and
      whether this process is still holding it. A conversation whose words came back from a
      session nobody holds is readable and not continuable, and that is the one thing a
      reader must not have to infer.
    -->
      <span class="sep-title">Goal agent</span>
      {#if group.subject.conversation?.harnessSessionId}
        <span
          class="sep-id mono"
          title="Harness session {group.subject.conversation.harnessSessionId}"
          >{group.subject.conversation.harnessSessionId}</span
        >
        <span class="sep-when"
          >read {whenText(group.subject.conversation.at)}</span
        >
      {/if}
      {#if group.subject.conversation !== undefined && !group.subject.conversation.live}
        <span class="chip">not this process's</span>
      {/if}
      {#if group.subject.awaiting}
        <span class="chip" data-tint="warning">waiting</span>
      {/if}
    {/snippet}

    {#snippet meter()}
      <ContextMeter
        meter={app.goalContextMeter}
        label="Goal agent context"
        facts={meterFacts}
      />
    {/snippet}

    {#snippet footnote()}
      Rows marked <strong>record</strong> are committed events and arrive in the
      order the store assigned them. Rows marked
      <strong>activity</strong> — including your own messages — are not part of the
      record and are not stored here. On a reload the conversation — your messages,
      the agent's words and its tool calls — comes back from the harness while the
      harness keeps it.
    {/snippet}

    {#snippet composer()}
      {#if question !== undefined}
        <!-- A7-Q's dock in the box's slot, while the goal agent waits on the operator. -->
        <div
          class="dock"
          bind:this={dockArea}
          role="presentation"
          onkeydown={onDockKey}
          onfocusin={() => (dockHadFocus = true)}
          onfocusout={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              !dockArea?.contains(event.relatedTarget)
            )
              dockHadFocus = false;
          }}
        >
          {#key question.pending.questionId}
            <QuestionDock bind:this={dock} {question} />
          {/key}
        </div>
      {:else}
        <!--
      Files come in three ways (A6 U13): dropped on the box, pasted into it, or picked with
      the `+`. The box says it will take a drop while one is over it.
    -->
        <form class={["box", dropping && "dropping"]} onsubmit={submit}>
          <label class="visually-hidden" for="goal-message"
            >Say something to this goal's agent</label
          >
          <!-- The files this message will carry, above the words and inside the border. -->
          {#if app.goalFiles.items.length > 0}
            <div class="tray-slot">
              <ComposerTray files={app.goalFiles} disabled={app.goalSending} />
            </div>
          {/if}
          <textarea
            id="goal-message"
            rows="3"
            placeholder="What should be investigated next?"
            bind:value={app.goalMessage}
            disabled={app.goalSending}
            {onkeydown}
            {onpaste}></textarea>
          <div class="strip">
            <span class="hint">
              It steers the planner; it cannot create intents itself. Enter
              sends, Shift+Enter for a new line.
            </span>
            <label class="visually-hidden" for="goal-attach"
              >Attach files to this message</label
            >
            <input
              bind:this={picker}
              id="goal-attach"
              class="visually-hidden"
              type="file"
              multiple
              disabled={app.goalSending}
              onchange={chosen}
            />
            <button
              bind:this={attachButton}
              class="square attach"
              type="button"
              disabled={app.goalSending}
              aria-label="Attach files to this message"
              title="Attach files to this message: drop or paste them here, or pick them"
              onclick={() => picker?.click()}
            >
              <IconPlus width="14" height="14" />
            </button>
            <button
              class="square submit"
              type="submit"
              disabled={!canSend}
              aria-label="Send to the goal agent"
              title="Send to the goal agent"
            >
              {#if app.goalSending}
                <span class="spinner" aria-hidden="true"></span>
              {:else}
                <IconArrowUp width="14" height="14" />
              {/if}
            </button>
          </div>
        </form>
      {/if}
      {#if app.goalSendDetail !== ""}
        <p class="error" role="alert">{app.goalSendDetail}</p>
      {/if}
      {#if app.goalAnswerNoticeShown !== ""}
        <!-- Only under the session whose answer it was (slice 6b). -->
        <p class="error" role="alert">{app.goalAnswerNoticeShown}</p>
      {/if}
    {/snippet}

    {#snippet controls()}
      {#if goalOpen && app.goalSessionMissing}
        <!-- A link naming a session this goal does not have (fix 1). -->
        <p class="hint" role="status">
          This session doesn't exist on this goal, so there is nothing to show
          or send to. Pick one of the goal's sessions above, or start a new one
          with +.
        </p>
      {:else if goalOpen && sessionEnded}
        <!-- An ended session (slice 6a): its credential is revoked; another session talks. -->
        <p class="hint">
          This session was ended: its harness session ended and its credential
          was revoked, so it takes no further message. What was said is above
          for as long as the harness keeps it. Open another session, or start a
          new one with +.
        </p>
      {:else if !active}
        <!--
        No composer, and a sentence instead of a disabled box. An ended goal's agent has no
        authority left, so a box that submitted into a refusal would be worse than one that
        explains itself — the same argument the end control on this page makes.
      -->
        <p class="hint">
          This goal has ended, so its agent has no authority left: nothing new
          is dispatched under it and no planner round is opened on it. What was
          said is above for as long as the harness keeps it.
        </p>
      {:else if app.goalAwaiting}
        <!--
        V2(chat): the goal chat has no Stop and no "Send now" (A6 U6 gives them to the
        importer only). This page knows a turn of the goal agent is running only as "a message
        of this tab's has had no reply yet" (`goalAwaiting`) and watches nothing on the server,
        so a turn the harness opened itself, or background work, is invisible here, and every
        message goes `queued`. The server has both halves already (`stopGoalTurn`, and
        `urgency` on `GoalMessageDraft`). V2 gives the goal conversation the importer's
        activity read (`ConversationActivity`, polled while it runs, started by its live
        words) and draws `ImporterChat`'s Stop pill and Send now over its composer.
      -->
        <span class="pulse" aria-hidden="true"></span>
        <span class="status" role="status">Waiting for the agent…</span>
        <Button
          size="sm"
          variant="quiet"
          onclick={() => void app.loadGoalConversation(app.openGoalId)}
        >
          Re-read
        </Button>
      {/if}
    {/snippet}
  </Chat>
</div>

{#if question?.refusal !== undefined}
  <!-- An answer or a dismissal the server refused (A7-Q, in the goal chat). -->
  <ErrorDialog
    {...question.refusal}
    opener={dockArea?.isConnected === true ? dockArea : null}
    ondismiss={() => question?.dismissRefusal?.()}
  />
{/if}

{#if app.goalFiles.refusal !== undefined}
  <!-- A file the composer would not take, or a message refused for its files (A6 U13). -->
  <ErrorDialog
    {...app.goalFiles.refusal}
    opener={attachButton ?? null}
    ondismiss={() => app.goalFiles.dismiss()}
  />
{/if}

<style>
  /* The picker above, the transcript filling the rest, the composer floating over it. */
  .drop-area {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
  }
  .session-bar {
    display: flex;
    align-items: center;
    flex: none;
  }
  .dock {
    flex: 1;
    min-width: 0;
  }
  /* The separator's own type. Its layout — the rule above it — belongs to {@link Chat}. */
  .sep-title {
    font: 600 12px/var(--lh-compact) var(--font-sans);
    color: var(--text-base);
  }
  .sep-id {
    max-width: 24ch;
    overflow: hidden;
    font-size: 10px;
    color: var(--text-muted);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .sep-when {
    font-size: 11px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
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
  /*
   * One container with the control strip inside its border, which is {@link ComposeBox}'s
   * arrangement and is deliberately the same: these are the only two places in this app
   * where something is submitted, and two different-looking composers would read as two
   * different kinds of action.
   */
  .box {
    display: flex;
    flex: 1;
    min-width: 0;
    flex-direction: column;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  textarea {
    width: 100%;
    padding: 10px 12px;
    border: 0;
    border-radius: var(--radius-md) var(--radius-md) 0 0;
    background: transparent;
    color: var(--text-base);
    /* 16px, so iOS and Android do not zoom the page on focus at tablet widths. */
    font: 400 16px/24px var(--font-sans);
    resize: vertical;
  }
  textarea:disabled {
    opacity: 0.55;
  }
  textarea:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  /* The files this message will carry, inside the border above the words (A6 U13). */
  .tray-slot {
    padding: 10px 12px 0;
  }
  /* A drag of files over the box: it says it will take them. */
  .box.dropping {
    border-style: dashed;
    border-color: var(--border-focus);
  }
  .strip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    /* 44px, the minimum comfortable target height, like the run composer's strip. */
    min-height: 44px;
    padding: 0 8px 0 12px;
  }
  .hint {
    flex: 1;
    min-width: 0;
    font-size: 11px;
    line-height: var(--lh-compact);
    color: var(--text-muted);
  }
  .square {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .submit {
    background: var(--bg-inverse);
    color: var(--text-inverse);
  }
  /*
   * Quiet beside the submit button, which is the only coloured thing on this surface. An
   * attach is a step towards a message rather than the action itself, and two filled
   * buttons in one strip would read as two ways to send.
   */
  .attach {
    background: transparent;
    color: var(--text-muted);
  }
  .attach:hover:not(:disabled) {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .attach:focus-visible,
  .submit:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .attach:disabled,
  .submit:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid currentColor;
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  /* The same pulse the run strip uses, and `aria-hidden` for the same reason: it is a
     second rendering of what the sentence beside it already says. */
  .pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-muted);
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    0%,
    100% {
      opacity: 0.35;
    }
    50% {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
      opacity: 0.7;
    }
  }
  .status {
    font-size: 12px;
    color: var(--text-base);
  }
  .error {
    margin: 0;
    font-size: 12px;
    line-height: var(--lh-compact);
    color: var(--state-fg-danger);
  }
</style>
