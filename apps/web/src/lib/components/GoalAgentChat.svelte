<script lang="ts">
  /**
   * The goal conversation (A9 H2–H2e): tell the goal agent what you want, watch it work,
   * answer what it asks, and pass ideas to the planner through it.
   *
   * **The same chat used everywhere else** (bug-forge C2, H2's note): `ChatShell` draws it —
   * the operator's bubble, the agent's prose, its tool rows and thinking, the turn footer,
   * the floating composer and the question dock in the composer's slot — over the goal's
   * own conversation builder (`chat.ts`), cut into turns by `goalChatThread.ts`. The goal
   * chat used to draw the older ledger-style rows; the importer's chat and the attempt
   * transcript page already drew this one.
   *
   * Above the transcript, H2's bar: the session picker with its `+` (H2b) on the left, the
   * goal agent's context meter on the right.
   *
   * **Goal chats are never ended by Pause or End** (bug-forge B, the operator's decision): a
   * paused or ended goal's chat keeps its composer, and a short line above it says so. Only
   * a session ended from the picker, or a link to a session the goal does not have, closes
   * the box, with the reason in its place.
   *
   * Nothing of the conversation is stored by bit: the replay is the harness's copy, and what
   * this tab sent is this tab's until the harness's copy brings it back (`chat.ts`).
   */
  import { goalIsOpen } from "@bit/contracts";
  import { untrack } from "svelte";

  import AgentPill from "./AgentPill.svelte";
  import Button from "./Button.svelte";
  import ChatShell from "./ChatShell.svelte";
  import ContextMeter from "./ContextMeter.svelte";
  import GoalModelPicker from "./GoalModelPicker.svelte";
  import GoalSessionPicker from "./GoalSessionPicker.svelte";
  import { applyPlace, constraintPlace, factPlace } from "../place";
  import { setNoteContext } from "../plannerChannels";
  import { setSavedContext } from "../savedReceipt";
  import type {
    ChatComposerSource,
    ChatQuestion,
    ChatSession,
    ComposerNotice,
    ThreadTurn,
  } from "../chatShell";
  import { goalThreadGroups } from "../goalChatThread";
  import type { MeterFact } from "../chat";
  import { provenanceModelIn, turnModelNameIn } from "../modelNames";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let goal = $derived(app.openGoalView);
  /**
   * The goal agent's definition, as the server chooses it (`goalAgentOf`): the only goal-role
   * definition of the target, or the one named `goal-agent` (bug-forge C3: the pill).
   */
  let goalAgentName = $derived.by(() => {
    const view =
      app.goalSettings.goalId === app.openGoalId
        ? app.goalSettings.goal
        : undefined;
    const goals = (view?.definitions ?? []).filter(
      (each) => each.role === "goal",
    );
    const chosen =
      goals.length === 1
        ? goals[0]
        : goals.find((each) => each.id === "goal-agent");
    return chosen?.id ?? "goal-agent";
  });
  /**
   * Whether the goal is still open. An ended goal's chat still takes messages (bug-forge B,
   * the operator's decision 2: goal chats are never ended by End or completion): the operator
   * talks the result over with the goal agent, whose writes the server refuses and whose
   * reads still work.
   */
  let goalOpen = $derived(goal === undefined || goalIsOpen(goal.status));
  /**
   * An ended goal-agent session takes no message (slice 6a): the picker ended it, so its
   * credential is gone. New session, or another session, is where to talk.
   */
  let sessionEnded = $derived(
    !app.goalNewSession && app.goalChatSessionView?.state === "ended",
  );
  let active = $derived(!sessionEnded && !app.goalSessionMissing);

  // A note card's state and its "Overview" link (goal-loop slice 4b; fix 1, M1): the state is
  // the goal's channels' as they stand now.
  setNoteContext({
    open: (number) => app.showPlannerNote(number),
    // No state while the channels' latest read failed: the card says nothing rather than
    // a state that may no longer be true (slice 4b L3).
    note: (number) =>
      app.plannerChannelsStale ? undefined : app.plannerNote(number),
  });

  // Where a saved fact's or constraint's card opens it (A26 S4).
  setSavedContext({
    place: (saved) =>
      saved.kind === "constraint"
        ? constraintPlace(app.viewTargetId, saved.id)
        : factPlace(app.viewTargetId, saved.id),
    open: (place) => void applyPlace(app, place),
  });

  /**
   * The question the goal agent waits on, in A7-Q's dock (goal-loop slice 4b, A9 H2/H2e): a
   * critical action ("The goal agent needs your approval"), "Send this note to the planner?",
   * an answer's confirmation. Esc dismisses it and gives the box back.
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

  /** Whether the model pill's dialog is open: a harness is being picked for the session. */
  let picking = $state(false);
  /*
   * A planner question waiting on a goal nobody has talked to yet (round chatquestion): the
   * tab's dot led here, so the chat opens on it. Untracked, so clearing a draft to write it
   * again does not open the chat under it.
   */
  $effect(() => {
    if (app.goalChatOpensOn !== undefined && !picking)
      untrack(() => app.openChatOnPlannerQuestion());
  });
  /** That question, said above the box while no chat is being opened on it, and why not. */
  let waitingQuestion = $derived.by<readonly ComposerNotice[]>(() => {
    const question = app.goalChatlessQuestion;
    if (question === undefined || app.goalChatIsOpening) return [];
    const opening = app.goalChatOpening;
    return [
      {
        key: "planner-question",
        text: `The planner asks: “${question.question}” Reply here to answer it.`,
        tone: "status",
      },
      ...(opening?.questionId === question.questionId
        ? [
            {
              key: "planner-question-refused",
              text: `The goal chat could not be opened on this question: ${opening.refused}`,
              tone: "alert",
              kind: "refusal",
            } as const,
          ]
        : []),
    ];
  });

  /** The short lines above the box: a refusal, the server's note on a send, the goal's state. */
  let notices = $derived.by<readonly ComposerNotice[]>(() => {
    const out: ComposerNotice[] = [];
    out.push(...waitingQuestion);
    if (app.goalSendDetail !== "")
      out.push({
        key: "send",
        text: app.goalSendDetail,
        tone: "alert",
        kind: "refusal",
      });
    // Only under the session whose answer it was (slice 6b).
    if (app.goalAnswerNoticeShown !== "")
      out.push({
        key: "answer",
        text: app.goalAnswerNoticeShown,
        tone: "alert",
        kind: "refusal",
      });
    // What a model switch did, under the session it was for (fix 1).
    if (app.goalModelNoticeShown !== "")
      out.push({
        key: "model",
        text: app.goalModelNoticeShown,
        tone: "status",
      });
    if (app.goalSessionNote !== "")
      out.push({ key: "session", text: app.goalSessionNote, tone: "status" });
    // A9 H2: after a restart the session is dormant, and the next message reopens it.
    else if (
      app.goalConversation !== undefined &&
      !app.goalConversation.live &&
      app.goalConversation.items.length > 0
    )
      out.push({
        key: "dormant",
        text: "This server no longer holds this session: your next message reopens it.",
        tone: "status",
      });
    // Goal chats outlive Pause and End (bug-forge B): said once, above the box.
    if (goal !== undefined && goal.status === "paused")
      out.push({
        key: "goal",
        text: "The goal is paused: no new rounds or attempts start. This chat stays open.",
        tone: "status",
      });
    else if (!goalOpen)
      out.push({
        key: "goal",
        text: "This goal is over. This chat stays open: its agent can talk it over and read what was recorded, and anything it would change is refused.",
        tone: "status",
      });
    return out;
  });

  /**
   * The box, or why there is none: an ended session and a session the goal does not have
   * close it with their reason in its place.
   */
  let composer = $derived.by<ChatComposerSource>(() => {
    if (app.goalSessionMissing)
      return {
        closed:
          "This session doesn't exist on this goal, so there is nothing to show or send to. Pick one of the goal's sessions above, or start a new one with +.",
      };
    if (sessionEnded)
      return {
        closed:
          "This session was ended from the picker, so it takes no further message. What was said is above for as long as the harness keeps it. Open another session, or start a new one with +.",
      };
    return {
      get draft() {
        return app.goalMessage;
      },
      set draft(value: string) {
        app.goalMessage = value;
      },
      files: app.goalFiles,
      // The box takes words while the chat opens, and they stay in it; Send waits.
      sending: app.goalSending || app.goalChatIsOpening,
      blocked: false,
      placeholder: app.goalChatIsOpening
        ? "Opening the goal chat…"
        : "Message the goal agent…",
      send: () => void app.sendGoalMessage(),
      notices,
    };
  });

  /** The model the agent's turns ran on, as its label, for the turn footer. */
  let runtime = $derived(app.goalAgentRuntime);
  /** The instance a reply's model is named from: the live turn's, else the session's row's. */
  let footerHome = $derived(
    runtime !== undefined
      ? { instanceId: runtime.instanceId }
      : app.goalChatSessionView?.harnessInstanceId != null
        ? { instanceId: app.goalChatSessionView.harnessInstanceId }
        : undefined,
  );

  const WORDS = {
    working: "The goal agent is working.",
    copyReply: "Copy the goal agent's reply",
    stopTurn: "",
    stopBackground: "",
    messageLabel: "Message the goal agent",
    sendLabel: "Send to the goal agent",
    sendTitle: "Send to the goal agent",
    sendQueuedTitle:
      "Send to the goal agent, queued: it reads this once it is done with what it is doing",
    countTitle: "Characters in this message",
    questionsAsked: (count: number) =>
      count === 1
        ? "The goal agent asks a question"
        : `The goal agent asks ${String(count)} questions`,
  };

  const session: ChatSession<ThreadTurn> = {
    get label() {
      return "Goal conversation";
    },
    get empty() {
      if (app.goalChatOpening !== undefined && app.goalChatIsOpening)
        return `The planner asks: “${app.goalChatOpening.question}” Opening the goal chat to answer it…`;
      return app.goalNewSession
        ? "A new session starts empty, but the goal agent still has the goal, its intents and the briefing; only the conversation is fresh."
        : "Nobody has talked to this goal's agent yet. Say what you want investigated; it reads, steers and passes ideas to the planner, and it never drafts intents itself.";
    },
    get groups() {
      return goalThreadGroups(app.goalConversationChat, app.goalAwaiting);
    },
    get note() {
      return "";
    },
    get connection() {
      // The conversation's read failing, said over the thread.
      return app.goalConversationDetail;
    },
    get turn() {
      return { working: app.goalAwaiting, background: false, stopping: false };
    },
    get composer() {
      return composer;
    },
    get question() {
      return question;
    },
    words: WORDS,
    get footer() {
      return {
        agent: "Goal agent",
        // The session's own harness instance first (bug-forge D fix 1, L4): the live turn's,
        // else the one its row recorded — so a reply read back after the session is no
        // longer live is named from its own catalogue ("GLM-5.3 Flash" on Pi), not from the
        // first other instance that happens to list the same id. The model that ran, never
        // a menu alias (Follow-ups T, B).
        name: (model: string) =>
          turnModelNameIn(app.harnesses, footerHome, model),
      };
    },
    sentNowTitle: "",
    loadFile: (path) => app.loadUploadedFile(path),
  };

  /**
   * What the context panel can say about this conversation: its session from the replay,
   * its harness and model from the last turn this tab sent (`app.goalAgentRuntime`), and how
   * much of it the harness still holds. A conversation this tab has only read shows its
   * session and not its model, which is the honest state.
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
    ...(runtime === undefined
      ? []
      : [
          { term: "Harness", value: runtime.instanceId },
          {
            term: "Model",
            value: provenanceModelIn(
              app.harnesses,
              runtime.instanceId,
              runtime.providerId,
              runtime.modelId,
            ),
          },
        ]),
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
</script>

<div class="goal-chat">
  <!-- H2's bar: the session picker and its + (H2b), the context meter at the right. -->
  <div class="session-bar">
    <GoalSessionPicker {app} disabled={app.goalChatIsOpening} />
    <span class="spacer"></span>
    <ContextMeter
      meter={app.goalContextMeter}
      label="Goal agent context"
      facts={meterFacts}
    />
  </div>
  <ChatShell {session} id="goal" rootClass="goal-thread" floating>
    {#snippet strip()}
      <!--
        The agent pill before the instance pill (bug-forge C3, A9 H2, A7 E7): the goal agent
        this chat runs as, shown but disabled — bit chooses it by role.
      -->
      <AgentPill
        name={goalAgentName}
        title="The goal agent this chat runs as. bit chooses it by role — the target's only goal-role definition, or the one named goal-agent — so it cannot be changed here."
      />
      <!-- A9 H2c: the session's harness › model › thinking (fix 1). -->
      <GoalModelPicker {app} bind:open={picking} />
    {/snippet}
    {#snippet controls()}
      {#if app.goalAwaiting && question === undefined}
        <!--
          V2(chat): no Stop or Send now for the goal agent yet; this page knows a turn runs
          only as "a message of this tab's has had no reply yet". Re-read asks the harness's
          copy again.
        -->
        <Button
          size="sm"
          variant="quiet"
          onclick={() => void app.loadGoalConversation(app.openGoalId)}
        >
          Re-read
        </Button>
      {/if}
    {/snippet}
  </ChatShell>
</div>

<style>
  /* The bar on top, the thread filling the rest, the composer floating over it (H2c). */
  .goal-chat {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }
  /* A9 H2: 44px, the picker at the left and the meter at the right, a rule under it. */
  .session-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 6px var(--edge, 32px) 6px 20px;
    border-bottom: 1px solid var(--border-base);
  }
  .spacer {
    flex: 1;
  }
  .goal-chat :global(.goal-thread) {
    flex: 1;
    min-height: 0;
  }
</style>
