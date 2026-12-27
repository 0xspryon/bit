/**
 * One long-lived agent session per goal: the conversation the operator actually opens.
 *
 * This is the third kind of supervised agent in this process and the only one that is not
 * a unit of work. A worker attempt and a planner round each have a row, a prompt, one
 * outcome and a settlement table; a goal conversation has **none of those**. It is created
 * on the operator's first message, prompted again for every message after it, and ends when
 * the process does or when something gives up on it. Nothing settles it, because there is
 * nothing for a settlement to be about.
 *
 * ## What is stored, which is almost nothing
 *
 * Operator messages and agent turns are **not persisted** (the goal and planner flow's
 * decisions 14 and 15, and this slice's ruling 4). The chat streams onto the in-process
 * narration bus while a browser is attached and replays from the harness afterwards
 * (`plan/goalNarration.ts`). Losing it to the harness's own retention is accepted.
 *
 * One thing *is* stored, and it is not a word of the conversation: the **session id**, in
 * `goal_sessions` (migration `0021`). It is there for two things that cannot be derived —
 * asking the harness for the prose after a reload needs the id, and telling a restart from
 * a fresh start needs a durable trace of a session this process can no longer reach. See
 * {@link GoalConversations.send} on `priorUnavailable`.
 *
 * ## What bounds a credential that never expires
 *
 * The agent's credential is issued with {@link McpCredentials.issueWithoutExpiry}: no clock
 * expiry at all (decision 4). A conversation is open for as long as the operator is working
 * the goal, which may be days, and an expiry would mean a conversation that stops working
 * mid-sentence for a reason the operator cannot see. Three things bound it instead, and
 * they are the whole list:
 *
 * 1. **Scope close.** Each session owns a `Scope` of its own, and the credential and the
 *    MCP registration are both acquired in it. {@link GoalConversations.close} closes that
 *    scope, and this layer's finalizer closes every one still open.
 * 2. **`revokeGoal`.** Called after the scope closes, as the check that it did its job —
 *    see `closeSession` in `harness/liveAgentSessions.ts` on why a non-zero count there is a
 *    bug and is logged as one.
 * 3. **Process death.** Grants live only in `mcp/credentials.ts`'s in-memory map.
 *
 * **Ending the goal is deliberately not on that list**, and this is the cascade decision
 * slice 4 left open. `store.checkGoalAuthority` already refuses every write under an ended
 * goal, so revoking would buy nothing a column does not already do — while it would take
 * away the agent's *reads*, and "summarise what we established" is a reasonable thing to
 * ask about a goal that has just been closed. For the same reason `revokeGoal` does not
 * cascade to the goal's planner **rounds**: a round holds its own credential, decision 8
 * says ending a goal interrupts nothing, and a round whose credential vanished could not
 * record the disposition that explains what it concluded. The two authorities are revoked
 * by the two things that own them.
 *
 * ## Several sessions per goal (goal-loop slice 6a)
 *
 * A goal has several goal-agent sessions at once, each with its own harness session,
 * credential, MCP registration and directory (`targets/<t>/goal/<sessionId>/`). The registry
 * is keyed by the **goal-agent session id**, not the goal: switching sessions in the picker
 * ends nothing, and ending one (`endSession`) revokes that one's credential alone. The one
 * session a goal had before migration `0011` keeps the goal's id as its session id, so its
 * directory and caller scope are unchanged. After a restart every session is dormant: the
 * next message to it reopens it (a resume when the harness still holds it, else a fresh
 * session that says so). A message naming no session goes to the goal's most recently
 * active open session, or opens the first.
 *
 * ## The target's facts (findings loop F2, fix 1)
 *
 * A harness keeps the system prompt a session was **first opened with**: Claude Code ignores
 * the one handed to a resume (measured), Pi takes a new one only when its process restarts.
 * So a goal-agent session's system prompt holds the facts current when its harness session
 * was first opened, the row records that text and every resume sends it again unchanged —
 * what bit renders is what the harness uses, on both.
 *
 * The row also records the **facts revision the agent was last told** (`facts_revision`).
 * When the target's revision differs from it, the next message into the session — a
 * delivery into a live one, or the message that resumes a dormant one — carries the current
 * block ahead of it in bit's own tag ({@link factsChangedMessage}), and the row moves to
 * that revision only once the agent has it: for a delivery into a live session, when the
 * harness narrates the message **taken** into the conversation (F2 review 2, L1 — accepting
 * it only queues it, and a queued message can be lost with the harness process); for the
 * message that resumes a dormant session, when the harness accepted it as that process's
 * opening prompt. A message still waiting to be taken leaves the row where it was, so one
 * sent meanwhile carries the block too. Once per change otherwise: nothing is sent on its
 * own, and nothing more while the revision stands. A session from before facts existed was
 * told none (`null`) and gets the block with its first message.
 *
 * ## A compaction (findings loop PC)
 *
 * A harness that compacts a goal-agent session replaces its conversation with a summary,
 * which can reword or drop the facts a message told it. The narrator records each
 * compaction once (`session_compactions`) and, when the goal re-sends state after one
 * (*Re-send state after a compaction*, read from the goal's settings then — a goal-agent
 * session has no attempt to stamp them on), marks it **owed**. A session compacted mid-turn
 * is sent the `after-compaction` message at once, as a message into its running turn; one
 * compacted with no turn running is sent nothing of its own — that would start a turn with
 * nothing to do — and gets the same message ahead of the next one into it, as changed facts
 * travel. Either way the mark is cleared when the agent has taken it. A target with no
 * approved fact has nothing to re-send, so nothing is sent and the mark is cleared.
 *
 * **Once.** The mark stays owed until the agent has *taken* the message, which mid-turn can
 * be a whole tool call later. A message sent in between — the operator's, or a second
 * compaction's — carries no second copy of the same facts (PC fix 1, PC-3): the one on its
 * way lands after both. Facts that changed since it was built still travel, as the changed
 * set, and a message refused or lost with its session silences nothing.
 *
 * ## An idle chat is closed
 *
 * Each live chat holds an agent process of its own (a Claude Code CLI or Pi, with its MCP
 * servers): tens of megabytes for as long as the server runs. So a chat nobody has used for
 * {@link GoalChatIdle} is closed by the spine (`LiveSessionRole.idle`) and its process ends.
 * Its row is not ended: the next message resumes the same harness session, as after a
 * restart, and the agent is told why (`GoalSessionDeparture` `idle`). A chat whose agent
 * works, waits on a question or has a critical action waiting for the operator is kept.
 */
import {
  ConversationModelRefused,
  GoalConversationRefused,
  GoalSessionRefused,
  type GoalSessionEnded,
  type GoalSessionsView,
  type GoalSessionView,
  type ConversationModelDraft,
  type ConversationModelSwitched,
  type ConversationStopRefused,
  type ConversationStopped,
  type ModelOptionSelection,
  type GoalConversationView,
  type GoalTurnAccepted,
  type QuestionAnswers,
  type QuestionSettled,
  type SteerUrgency,
  QuestionRefused,
  goalIsOpen,
  listedModelOf,
  questionAnswersProblem,
} from "@bit/contracts";
import {
  Context,
  Effect,
  Layer,
  Option,
  Scope,
  Semaphore,
  Stream,
  type Duration,
} from "effect";

import { isHarnessSide, logRefusedOpen } from "../harness/harnessFailure";
import type {
  AgentHarness,
  HarnessFailure,
  HarnessNarration,
} from "../harness/agentHarness";
import { derivedMessageId } from "../harness/messageId";
import type { QuestionNotPending } from "../harness/errors";
import { pendingQuestionView } from "../harness/questions";
import {
  foundNoSession,
  makeLiveAgentSessions,
  newDeliveryId,
  type LiveAgentSession,
  type LiveStatus,
} from "../harness/liveAgentSessions";
import {
  askModels,
  resolveSessionModelOptions,
  resolveThinkingOptions,
} from "../harness/modelOptions";
import {
  checkModelSwitch,
  modelSwitched,
  modelSwitchRefusal,
  recordRefusal,
  sameModelChoice,
  type CheckedModelSwitch,
} from "../harness/modelSwitch";
import { HarnessResolver } from "../harness/resolver";
import { runsWithFullAccess } from "@bit/prompts";
import { untoldYoloNotice, yoloQuestion } from "./yoloQuestion";
import { turnStopped, turnStopRefusal } from "../harness/turnStop";
import {
  roleDirectoryMatcher,
  sessionReopen,
  type SessionReopen,
} from "../harness/sessionReopen";
import { FleetStore, isRoleDirectoryId } from "../persistence/fleet";
import type { StoredGoalSession } from "../persistence/goalSessionStore";
import { McpCredentials } from "../mcp/credentials";
import { TargetStores } from "../persistence/targetStores";
import {
  COMPACTION_SLOT,
  COMPACTION_STEER_URGENCY,
  compactionOf,
} from "../run/compactions";
import { RunNarrations } from "../run/narration";
import { narrateCoalesced } from "../run/streamingCoalescer";
import { WorkerEndpoints } from "../run/supervisor";
import {
  GOAL_AGENT_DEFINITION_ID,
  defaultPillInstance,
  goalObjectiveText,
} from "@bit/contracts";
import {
  afterCompactionMessage,
  factsBlock,
  factsChangedMessage,
  goalPermissionsChangedMessage,
  permissionSetLines,
  sessionPermissions,
  goalResumeMessage,
  goalTaskReadyMessage,
  openPlannerQuestionsMessage,
  roleSystemPrompt,
  type GoalRunningState,
  type GoalSessionDeparture,
} from "@bit/prompts";
import { newGoalSessionId } from "../persistence/identifier";
import {
  cameOf,
  criticalActionPlace,
  criticalActionQuestion,
} from "./criticalQuestion";
import { briefText, definitionText, goalAgentOf } from "../agent/promptTexts";
import { SessionTasks, type TaskRegistration } from "../agent/sessionTasks";
import { goalAgentTask } from "../agent/taskContent";
import { conversationTurnMarks } from "../conversation/turnMarks";
import { goalConversationNarration } from "./goalNarration";
import { attachmentView } from "../harness/attachments";
import { uploadsFolderIn, type ReadUpload } from "../upload/uploads";

/**
 * One goal's live conversation, as this process holds it.
 *
 * The registry's entry (`harness/liveAgentSessions.ts`), keyed by goal id, with the one thing
 * the goal path keeps beside it: the provenance a `GoalTurnAccepted` reports. Everything
 * about how long the entry lives — the scope, the narrator, the opening permit and the
 * `preambled` flag — is the spine's, and its header carries the arguments that used to be
 * here, including why `preambled` is the one thing that makes the outside-the-permit fast
 * path safe.
 */
type LiveConversation = LiveAgentSession<{
  readonly providerId: string;
  readonly modelId: string;
  /** The goal the session belongs to: the registry's id is the goal-agent session's. */
  readonly goalId: string;
}>;

/** No question of this goal's agent is waiting: answered, dismissed, withdrawn, or let go. */
const notWaiting = (questionId: string): QuestionRefused =>
  new QuestionRefused({
    questionId,
    reason: "settled",
    detail:
      "The goal agent is no longer waiting on these questions: they were answered or dismissed, a Stop withdrew them, or this server no longer holds the conversation. Send your answers as a message instead.",
  });

/** A harness's refusal of an answer or a dismissal, as the route's. */
const questionRefusal =
  (questionId: string, how: "answer" | "dismiss") =>
  (failure: HarnessFailure | QuestionNotPending): QuestionRefused =>
    failure._tag === "QuestionNotPending"
      ? failure.reason === "settled"
        ? notWaiting(questionId)
        : new QuestionRefused({
            questionId,
            reason: failure.reason,
            detail: failure.detail,
          })
      : new QuestionRefused({
          questionId,
          reason: "harness_unreachable",
          detail:
            how === "answer"
              ? `the harness did not answer (${failure.message}), so whether it took this is not known. Your answers are kept; try again.`
              : `the harness did not answer (${failure.message}), so whether the agent was told you declined is not known.`,
        });

/** Collapses everything opening a conversation can fail with into one typed refusal. */
const refuse = (error: {
  readonly _tag: string;
  readonly message?: string;
  readonly reason?: string;
  readonly detail?: string;
}): GoalConversationRefused => {
  switch (error._tag) {
    case "FleetError":
      return new GoalConversationRefused({
        reason:
          error.reason === "invalid_role_id"
            ? "goal_directory_unusable"
            : "target_unavailable",
        detail: error.message ?? "that target could not be opened",
      });
    case "RoleDirectoryRefused":
      return new GoalConversationRefused({
        reason: "goal_directory_unusable",
        detail:
          error.message ??
          "this goal's directory cannot be used, so no conversation was opened",
      });
    case "HarnessTransportError":
    case "HarnessDecodeError":
      return new GoalConversationRefused({
        reason: "harness_unreachable",
        detail: error.message ?? "the agent harness did not answer",
      });
    case "HarnessNotReady":
      return new GoalConversationRefused({
        reason: "harness_not_ready",
        detail:
          error.message ?? "that harness instance is not usable on this server",
      });
    case "UploadWriteFailed":
      // The message's files would not go to disk (A6 F9). Nothing was asked of the
      // harness, and a live session is kept.
      return new GoalConversationRefused({
        reason: "upload_unwritable",
        detail:
          error.message ??
          "the message's files could not be stored, so nothing was sent",
      });
    case "CredentialRefused":
      // Unreachable through `issueWithoutExpiry`, whose parameter is a goal binding. Mapped
      // rather than died on, because a security boundary that refuses should be reported as
      // a refusal and not as a crash.
      return new GoalConversationRefused({
        reason: "store_unavailable",
        detail:
          error.message ??
          "a credential for this goal's agent could not be minted",
      });
    default:
      return new GoalConversationRefused({
        reason: "store_unavailable",
        detail:
          error.message ?? "this target's database could not be written to",
      });
  }
};

/** How long a goal chat may go unused before it is closed: one hour (`GOAL_CHAT_IDLE_MS`). */
export const GoalChatIdle = Context.Reference<number>("bit/plan/GoalChatIdle", {
  defaultValue: () => 3_600_000,
});

/** Why a reopened chat's session had gone, for the operator. */
const DEPARTURE_NOTE: Record<GoalSessionDeparture, string> = {
  process_exit:
    "The harness process that ran this conversation ended on its own",
  unresponsive:
    "bit closed this conversation's session because the harness did not take a message into it in time",
  idle: "bit closed this conversation's session because it had not been used for a while",
};

export class GoalConversations extends Context.Service<
  GoalConversations,
  {
    /**
     * Gives one operator message to a goal's agent, opening the conversation if needed.
     *
     * Returns as soon as the session has the message. The turn is the model's to take and
     * what it says arrives on the narration bus.
     *
     * **The first message does a great deal and the second does almost nothing**, which is
     * the shape worth knowing: message one creates the goal's directory, checks it is
     * outside the workspace, resolves a harness, creates a session, mints a credential with no
     * clock expiry, registers the goal MCP endpoint under it, subscribes to narration,
     * records the session id and sends the prompt. Message two is a `prompt` into the same
     * session, queued behind whatever it is doing — or, at `preemptive` urgency, landed at
     * its next step boundary.
     */
    readonly send: (input: {
      readonly targetId: string;
      readonly goalId: string;
      /**
       * The goal-agent session the message is for (slice 6a). Absent: the goal's most
       * recently active open session, or a new one when it has none.
       */
      readonly goalSessionId?: string | undefined;
      /** New session (A9 H2b): open a fresh session with this first message. */
      readonly newSession?: boolean | undefined;
      /**
       * What a session this message **creates** opens on (round uata, UAT item 10): the
       * harness instance, model and options the operator staged in the new session's model
       * pill. Each is optional; what is left out comes from the goal's goal-agent pill, as
       * before. Read only by an open that has no row yet — a session that exists keeps the
       * instance and model its row records, whatever this says. An instance that is not
       * configured or not ready is refused as any open's is; a model the instance does not
       * list is refused `model_unavailable`, and nothing is opened.
       */
      readonly openOn?:
        | {
            readonly instanceId?: string | undefined;
            readonly model?: string | undefined;
            readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
          }
        | undefined;
      /** The operator's words, trimmed by the payload decoder and otherwise untouched. */
      readonly text: string;
      /**
       * The text is bit's own (a restart's continuation note), not the operator's: a
       * resumed session's first message carries it inside bit's tag (goal port P3).
       */
      readonly fromBit?: boolean | undefined;
      /** How a message into a running turn lands. `queued` when absent. */
      readonly urgency?: SteerUrgency | undefined;
      /**
       * The files the message carried (A6 F9), read and checked by the route. Stored in
       * `goal/<goalId>/uploads/`, the goal agent's own directory's, and given to the harness
       * with this message — the only way a goal agent is given files since the attach route
       * was retired (U13).
       */
      readonly uploads?: readonly ReadUpload[] | undefined;
      /**
       * `text` is a whole message of bit's, already tagged — Answer's brief (goal-loop slice
       * 4b) — not the operator's words. Delivered as written; on a session this opens, after
       * the opening (or the resume text) in a tag of its own.
       */
      readonly bitMessage?: boolean | undefined;
      /**
       * Run once the harness has taken this message into the conversation: the session's
       * narration says `taken` naming its id, which is the moment the message is an entry
       * of the transcript the agent reads (slice 6b, 6a review 5). What bit's own answers
       * to critical actions use to mark themselves told, so a message queued and then lost
       * to a stopping server is not counted.
       *
       * Only for a message delivered into a session already open (`conversation:
       * "continued"`). One that opens a session is its opening prompt, and is never run
       * this; the caller reads `conversation` to tell. Never run if the session ends first.
       */
      readonly onTaken?: Effect.Effect<void> | undefined;
    }) => Effect.Effect<GoalTurnAccepted, GoalConversationRefused>;
    /**
     * Answers the question the goal agent is waiting on (goal-loop slice 4b; A7-Q's dock in
     * the goal chat). Refused `settled` when this server holds no session for the goal or the
     * harness no longer lists the question, `invalid` when the answers do not fit it.
     */
    readonly answerQuestion: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId?: string | undefined;
      readonly questionId: string;
      readonly answers: QuestionAnswers;
    }) => Effect.Effect<QuestionSettled, QuestionRefused>;
    /** Dismisses the goal agent's question: it is told the operator declined. */
    readonly dismissQuestion: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId?: string | undefined;
      readonly questionId: string;
    }) => Effect.Effect<QuestionSettled, QuestionRefused>;
    /**
     * One goal's conversation as a reloaded tab replays it, from the harness.
     *
     * Never fails: every way of having no prose is one of five sources with a sentence.
     * See `plan/goalNarration.ts`.
     */
    readonly replay: (input: {
      readonly targetId: string;
      readonly goalId: string;
      /** Absent: the goal's most recently active session. */
      readonly goalSessionId?: string | undefined;
      readonly limit?: number | undefined;
      readonly fetchTimeout?: Duration.Input | undefined;
    }) => Effect.Effect<GoalConversationView>;
    /**
     * The session this process holds for a goal's conversation right now, or `undefined`.
     *
     * Synchronous and read-only: it looks at the registry and opens, prompts and closes
     * nothing. It is what lets a list say "live" about a conversation without asking the
     * harness, and it is the one place a goal conversation's model is known — `goal_sessions`
     * does not record it. An entry still being opened is reported: it holds a credential.
     */
    readonly live: (goalSessionId: string) =>
      | {
          readonly sessionId: string;
          readonly model: string;
          readonly goalId: string;
        }
      | undefined;
    /** Every session this process holds for one goal (slice 6a), in no order. */
    readonly liveForGoal: (goalId: string) => readonly {
      readonly goalSessionId: string;
      readonly sessionId: string;
      readonly model: string;
    }[];
    /** Whether a held session's turn is running, from the registry. */
    readonly status: (goalSessionId: string) => Effect.Effect<LiveStatus>;
    /**
     * How many times the operator has spoken to one goal-agent session in this process
     * (round goaldef): each message of theirs it took, and each answer in its question
     * dock. Never bit's own messages. `edit_goal` saves a proposed change only once this
     * has moved since the proposal.
     */
    readonly operatorInputs: (goalSessionId: string) => Effect.Effect<number>;
    /**
     * A goal's goal-agent sessions for the picker (slice 6a, A9 H2b), most recently active
     * first, each with its state. Never fails: a store that cannot be read lists none.
     */
    readonly sessions: (input: {
      readonly targetId: string;
      readonly goalId: string;
    }) => Effect.Effect<GoalSessionsView>;
    /**
     * Ends one goal-agent session (the picker's End session): its grant is revoked first,
     * the row records `operator`, its pending critical actions are withdrawn (nothing of them
     * is sent), and its turn is cut and its harness session ended. Its transcript stays the
     * harness's. Ending one never touches the goal's other sessions.
     */
    readonly endSession: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId: string;
    }) => Effect.Effect<GoalSessionEnded, GoalSessionRefused>;
    /** Closes every session this process holds for one goal (the goal ended). */
    readonly closeGoal: (goalId: string) => Effect.Effect<void>;
    /**
     * Gives up on one goal's conversation: interrupts its narration, closes its scope and
     * revokes its credential. Idempotent, and safe for a goal with no live conversation.
     *
     * Nothing in this build calls it per goal yet — it is what this layer's own finalizer
     * uses for every session on shutdown — and it is on the interface rather than private
     * because "the authority ends when something closes it" is a claim a test has to be
     * able to make.
     */
    readonly close: (goalSessionId: string) => Effect.Effect<void>;
    /**
     * Stops the turn running in one goal's conversation, and keeps the conversation (A6 F5).
     *
     * The spine's `interrupt`, and **not {@link close}**: the session stays held with its
     * credential and the next message continues it. A goal with no conversation held here,
     * or one idle, is answered as such rather than refused. A goal's id names its
     * conversation across every session it has had, so there is no successor to follow.
     */
    readonly stopTurn: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId?: string | undefined;
    }) => Effect.Effect<ConversationStopped, ConversationStopRefused>;
    /**
     * Moves one goal's conversation onto another model of its harness, or other options of
     * its model (A6 F4).
     *
     * `ScopeImporter.switchModel` for a goal: the harness is the one `goal_sessions` records
     * and is never changed here; the model is checked against that instance's catalogue and
     * the options resolved against the new model; a live session is switched under the
     * spine's one-at-a-time claim and opening permit, then the registry and the row follow.
     * A session not held here has only its row changed, and the next message — resumed or
     * fresh, on that same instance — opens on it. A goal nobody has talked to has no
     * harness yet and is refused as `no_session`; a goal that is not active is refused as
     * `conversation_ended`, for `send`'s reason.
     */
    readonly switchModel: (
      input: {
        readonly targetId: string;
        readonly goalId: string;
        readonly goalSessionId?: string | undefined;
      } & ConversationModelDraft,
    ) => Effect.Effect<ConversationModelSwitched, ConversationModelRefused>;
  }
>()("bit/plan/GoalConversations") {
  static readonly layer: Layer.Layer<
    GoalConversations,
    never,
    | HarnessResolver
    | TargetStores
    | FleetStore
    | McpCredentials
    | WorkerEndpoints
    | RunNarrations
  > = Layer.effect(
    GoalConversations,
    Effect.suspend(() => make()),
  );

  /**
   * A conversation service for a process that has no harness to drive.
   *
   * `RunSupervisor.unavailable`'s arrangement and its reason: a server whose configured
   * harness is missing still boots and still serves the browser. `send` refuses
   * `no_harness` and `replay` still answers — from the store, which is why this requires
   * `TargetStores` — so a goal that has never been talked to reads as `absent` rather than
   * as a conversation the harness has forgotten. Those are different facts and a build with
   * no harness has no reason to confuse them.
   */
  static readonly unavailable: Layer.Layer<
    GoalConversations,
    never,
    TargetStores
  > = Layer.effect(
    GoalConversations,
    Effect.gen(function* () {
      const stores = yield* TargetStores;
      return GoalConversations.of({
        send: () =>
          Effect.fail(
            new GoalConversationRefused({
              reason: "no_harness",
              detail:
                "this server has no agent harness, so there is nothing to hold a conversation in: either the harness HARNESS names could not be started, or it was switched off with HARNESS=0. Check that the harness is installed and authenticated, then restart.",
            }),
          ),
        replay: (input) =>
          recordedSession(
            stores,
            input.targetId,
            input.goalId,
            input.goalSessionId,
          ).pipe(
            Effect.flatMap((recorded) =>
              goalConversationNarration({
                resolver: undefined,
                targetId: input.targetId,
                goalId: input.goalId,
                goalSessionId:
                  recorded?.goalSessionId ?? input.goalSessionId ?? null,
                recorded,
                liveSessionId: undefined,
                ...(input.limit === undefined ? {} : { limit: input.limit }),
              }),
            ),
          ),
        live: () => undefined,
        liveForGoal: () => [],
        status: () => Effect.succeed({ _tag: "not_live" } as const),
        sessions: (input) =>
          listSessions(
            stores,
            input,
            () => undefined,
            () => undefined,
          ),
        endSession: (input) =>
          endRecorded(stores, input).pipe(
            Effect.map((ended) => ({
              goalSessionId: input.goalSessionId,
              ended: ended.ended,
              credentialsRevoked: 0,
              // The critical-action service withdraws them, after this (fix 2).
              withdrawnCritical: 0,
            })),
          ),
        closeGoal: () => Effect.void,
        close: () => Effect.void,
        operatorInputs: () => Effect.succeed(0),
        answerQuestion: (input) => Effect.fail(notWaiting(input.questionId)),
        dismissQuestion: (input) => Effect.fail(notWaiting(input.questionId)),
        // No harness, so no session this server could hold.
        stopTurn: (input) =>
          Effect.succeed(
            turnStopped({
              found: { _tag: "not_live" },
              conversationId: input.goalId,
              what: "this conversation",
            }),
          ),
        switchModel: () =>
          Effect.fail(
            new ConversationModelRefused({
              reason: "harness_not_ready",
              detail:
                "this server has no agent harness, so no goal conversation's model can be switched.",
            }),
          ),
      });
    }),
  );
}

/**
 * The session recorded for one goal, or `undefined` for a goal nobody has talked to.
 *
 * A failure to read it is **not** reported: the replay this feeds has no error channel, and
 * "the row could not be read" is indistinguishable to an operator from "there is no row"
 * — both mean this screen has no conversation to show. The failure is logged instead, and
 * the one thing that must not happen is a goal page that will not load because a side panel
 * could not answer.
 */
const recordedSession = (
  stores: TargetStores["Service"],
  targetId: string,
  goalId: string,
  goalSessionId?: string | undefined,
) =>
  stores.open(targetId).pipe(
    Effect.flatMap((store) =>
      goalSessionId === undefined
        ? store.goalSession(goalId)
        : Effect.map(store.goalSessionById(goalSessionId), (row) =>
            row === undefined || row.goalId !== goalId ? undefined : row,
          ),
    ),
    Effect.scoped,
    Effect.catchCause((cause) =>
      Effect.andThen(
        Effect.logWarning(
          "a goal's recorded conversation session could not be read; the conversation is reported as absent",
          { targetId, goalId, cause },
        ),
        Effect.succeed(undefined),
      ),
    ),
  );

/** One session row as the picker shows it, with what only this process knows. */
const sessionView = (
  row: StoredGoalSession,
  goalOpen: boolean,
  held: { readonly running: boolean; readonly waiting: boolean } | undefined,
  pendingCritical: number,
  driver: string | undefined,
  /** Its question whether to turn on YOLO mode waits for the operator (round yolo1). */
  asksYolo: boolean,
): GoalSessionView => ({
  goalSessionId: row.goalSessionId,
  goalId: row.goalId,
  title: null,
  // Only End session ends one (bug-forge B): an ended goal's chats stay open.
  state:
    row.endedAt !== null
      ? "ended"
      : pendingCritical > 0 || asksYolo || held?.waiting === true
        ? "needs_attention"
        : held?.running === true
          ? "running"
          : "idle",
  live: held !== undefined,
  harnessSessionId: row.harnessSessionId,
  harnessInstanceId: row.harnessInstanceId,
  model: row.model,
  modelOptions: row.modelOptions ?? [],
  openedAt: row.openedAt,
  lastActiveAt: row.lastActiveAt,
  endedAt: row.endedAt ?? null,
  pendingCritical,
  fullAccess: runsWithFullAccess("goal", driver),
});

/**
 * A goal's sessions for the picker. `held` says, for a session this process holds, whether
 * its turn runs and whether its agent waits on a question.
 */
const listSessions = (
  stores: TargetStores["Service"],
  input: { readonly targetId: string; readonly goalId: string },
  held: (
    goalSessionId: string,
  ) =>
    | Effect.Effect<{ readonly running: boolean; readonly waiting: boolean }>
    | undefined,
  /** Which driver an instance is, for the full-access mark; see `runsWithFullAccess`. */
  driverOf: (instanceId: string) => string | undefined,
): Effect.Effect<GoalSessionsView> =>
  stores.open(input.targetId).pipe(
    Effect.flatMap((store) =>
      Effect.all({
        goal: store.loadGoal(input.goalId),
        rows: store.goalSessionsForGoal(input.goalId),
        pending: store.pendingCriticalActions({ goalId: input.goalId }),
        asksYolo: store.pendingYoloRequests,
      }),
    ),
    Effect.scoped,
    Effect.flatMap(({ goal, rows, pending, asksYolo }) =>
      Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const status = held(row.goalSessionId);
          const state = status === undefined ? undefined : yield* status;
          return sessionView(
            row,
            goal !== undefined && goalIsOpen(goal.status),
            state,
            pending.filter(
              (action) => action.goalSessionId === row.goalSessionId,
            ).length,
            row.harnessInstanceId === null
              ? undefined
              : driverOf(row.harnessInstanceId),
            asksYolo.some((each) => each.goalSessionId === row.goalSessionId),
          );
        }),
      ),
    ),
    Effect.map((sessions) => ({ goalId: input.goalId, sessions })),
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logWarning("a goal's sessions could not be read", {
          goalId: input.goalId,
          cause,
        }),
        { goalId: input.goalId, sessions: [] },
      ),
    ),
  );

/** Records a session's end in the store: answers whether this ended it. */
const endRecorded = (
  stores: TargetStores["Service"],
  input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly goalSessionId: string;
  },
): Effect.Effect<{ readonly ended: boolean }, GoalSessionRefused> =>
  stores.open(input.targetId).pipe(
    Effect.flatMap((store) =>
      Effect.gen(function* () {
        const row = yield* store.goalSessionById(input.goalSessionId);
        if (row === undefined || row.goalId !== input.goalId)
          return yield* new GoalSessionRefused({
            reason: "unknown_session",
            detail: `no goal-agent session ${input.goalSessionId} is recorded on goal ${input.goalId}`,
          });
        return yield* store.endGoalSession(input.goalSessionId, "operator");
      }),
    ),
    Effect.scoped,
    Effect.mapError((failure) =>
      failure._tag === "GoalSessionRefused"
        ? failure
        : new GoalSessionRefused({
            reason: "store_unavailable",
            detail: `the session's end could not be recorded: ${failure.message}`,
          }),
    ),
  );

const make = Effect.fnUntraced(function* () {
  const resolver = yield* HarnessResolver;
  const driverOf = (instanceId: string): string | undefined =>
    resolver.instances.find(
      (listing) => listing.instance.instanceId === instanceId,
    )?.instance.driver;
  const stores = yield* TargetStores;
  const fleet = yield* FleetStore;
  const credentials = yield* McpCredentials;
  const narrations = yield* RunNarrations;
  const endpoints = yield* WorkerEndpoints;
  /** Every live session's task and write gate (goal port slice F), when the process has it. */
  const tasks = Option.getOrUndefined(
    yield* Effect.serviceOption(SessionTasks),
  );
  /**
   * Each open session's task registration, by its scope: what its close releases, and the
   * only one it may (B1, F review 2 L1).
   */
  const registrations = new WeakMap<Scope.Scope, TaskRegistration>();

  /**
   * What bit's record shows running for one goal: its running worker attempts and a running
   * planner round (goal port slice F, P8 review F1). A read that fails says nothing is known
   * rather than refusing the reopen: the note then tells the agent to check, as it always does.
   */
  const goalRunningState = (
    targetId: string,
    goalId: string,
  ): Effect.Effect<GoalRunningState> =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) =>
        Effect.all({
          attempts: store.attemptsForGoal(goalId),
          rounds: store.roundsForGoal(goalId),
        }),
      ),
      Effect.scoped,
      Effect.map(({ attempts, rounds }) => ({
        attempts: attempts
          .filter((attempt) => attempt.status === "running")
          .map((attempt) => ({
            attemptId: attempt.id,
            intentId: attempt.intent_id,
            worker: attempt.definition_id ?? attempt.worker_id,
          })),
        roundId: rounds.find((round) => round.status === "running")?.roundId,
      })),
      Effect.orElseSucceed((): GoalRunningState => ({ attempts: [] })),
    );

  /**
   * Whether a chat unused for its time is kept all the same: its harness holds a message for
   * the next turn (Pi, after a Stop: only the driver's memory has it, and the operator was
   * told it will run), or it waits on the operator — a question its agent asked, or a
   * critical action not yet decided. What cannot be read counts, so the chat is kept.
   */
  const heldOpen = (entry: LiveConversation): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (yield* entry.harness.holding(entry.sessionId)) return true;
      const asked = yield* entry.harness.pendingQuestions(entry.sessionId);
      if (asked.length > 0) return true;
      const store = yield* stores.open(entry.targetId);
      const actions = yield* store.pendingCriticalActions({
        goalSessionId: entry.id,
      });
      return (
        actions.length > 0 ||
        (yield* store.openYoloRequestOf(entry.id)) !== undefined
      );
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => true),
    );

  /**
   * The goal surface's registry on the shared spine (`harness/liveAgentSessions.ts`).
   *
   * What this file used to hold inline and now does not: the `live` map, the per-goal
   * opening permit with its re-read inside, the acquire order, `closeSession` and the
   * finalizer. The spine's header carries each of their arguments, and the one measured
   * defect behind the permit is restated there: two concurrent first messages on one goal
   * each opened a session, and the loser's **no-expiry** goal credential and live MCP
   * registration — in the goal's own directory — stayed alive until process death.
   *
   * What stays here is what makes it a *goal*: the goal endpoint, a no-clock goal
   * credential, and `revokeGoal` as the belt-and-braces check whose non-zero answer is a
   * bug (`closeSession` there; this module's header on why).
   */
  const sessions = yield* makeLiveAgentSessions<LiveConversation["meta"]>(
    { endpoints },
    {
      // The **goal** endpoint. A goal credential at the planner URL is a `401` before any
      // tool list is produced — which is what makes "no `create_exploration_intent`" a property of the
      // registration rather than of a filter.
      endpoint: (urls) => urls.goalMcp,
      // Full permissions (slice 6b): the role list's one map decides.
      permissions: sessionPermissions("goal"),
      role: "goal",
      issue: (input) =>
        credentials.issueWithoutExpiry({
          // A goal agent, said rather than implied: the registry takes a tagged binding,
          // and only a goal binding may be issued without a clock expiry. One grant per
          // goal-agent session (slice 6a): the registry's id is the session's.
          _tag: "goal",
          targetId: input.targetId,
          goalId: input.meta.goalId,
          goalSessionId: input.id,
        }),
      // This session's grants only: ending one session leaves the goal's others theirs.
      revokeStray: credentials.revokeGoalSession,
      // What a restart reads to tell a session cut off mid-turn from an idle one (P4 fix
      // 1, M2): every goal-agent session of a goal has its own mark (goal port P7).
      turns: conversationTurnMarks(stores, "goal conversation"),
      // Its task goes with its grant (goal port slice F) — its own registration only, never
      // one a reopen of the same id made while this close was in flight (B1, F review 2 L1).
      afterClose: (entry) =>
        Effect.suspend(() => {
          const registration = registrations.get(entry.scope);
          registrations.delete(entry.scope);
          return registration === undefined
            ? Effect.void
            : registration.release;
        }),
      idle: {
        afterMs: yield* GoalChatIdle,
        holds: heldOpen,
        // An open page still shows the chat as held here: nobody asked for this close, so
        // nothing else tells it.
        closed: (entry) =>
          narrations.publish({
            targetId: entry.targetId,
            subject: {
              _tag: "goal",
              goalId: entry.meta.goalId,
              goalSessionId: entry.id,
            },
            harnessSessionId: entry.sessionId,
            entry: {
              type: "bit.connection.closed",
              sequence: undefined,
              at: Date.now(),
              outcome: undefined,
              detail: {
                _tag: "connection",
                state: "closed",
                reason: "this server stopped holding the session",
              },
            },
          }),
      },
      words: {
        unregisterRefused:
          "a harness would not take back a goal agent's MCP registration; the credential behind it is revoked either way",
        strayCredential:
          "a goal credential outlived its session's scope and had to be revoked explicitly; the scope that acquired it should have done that",
        closed: "a goal-agent session was closed",
        idKey: "goalSessionId",
      },
    },
  );

  /**
   * Gives one message to a conversation that is already live.
   *
   * Extracted because there are **two** places that reach it: an operator message with a
   * live entry already in hand, and one that waited on the opening permit and found that
   * the conversation it was about to create had been created by somebody else. A second
   * copy of this would be a second decision about delivery timing.
   *
   * The delivery itself is the spine's {@link LiveAgentSessions.deliver}: a `steer` at the
   * operator's urgency (`queued` by default) with a minted message id, and a refusal closes the session as
   * `refused` so the next message opens a fresh one. The scope importer's conversation
   * delivers through the same call, which is why it is there rather than here.
   */
  /**
   * What to run when a message is taken into its conversation, by the id it was delivered
   * under (slice 6b: `send`'s `onTaken`). Taken off when it runs, when its delivery is
   * refused, and when its session's narrator ends — a message not taken by then is lost.
   */
  const takenWaiters = new Map<
    string,
    {
      readonly goalSessionId: string;
      readonly run: Effect.Effect<void>;
      /**
       * Set on the waiter of a compaction's own message (PC fix 1, PC-3): the facts
       * revision that message carries. While it waits, the session's next message carries
       * the same facts nowhere else ({@link compactionAnswerInFlight}).
       */
      readonly afterCompaction?: number;
    }
  >();
  /**
   * Sessions whose mid-turn compaction is being answered right now — from the moment the
   * narrator saw it until its message is with the harness (or was not sent) — by how many
   * (PC fix 1, PC-3). Counted before the compaction is marked owed, so an operator message
   * arriving in between does not find a mark with nobody answering it.
   */
  const answeringCompaction = new Map<string, number>();
  const countAnswering = (goalSessionId: string, by: 1 | -1): void => {
    const next = (answeringCompaction.get(goalSessionId) ?? 0) + by;
    if (next > 0) answeringCompaction.set(goalSessionId, next);
    else answeringCompaction.delete(goalSessionId);
  };
  /**
   * Whether a compaction's own message is on its way to this session with the facts at
   * `revision` (PC fix 1, PC-3): being built, or with the harness and not taken yet. The
   * agent gets its facts **once**: a message sent meanwhile carries no second copy. The
   * operator's message used to carry one, because the compaction's mark stays owed until
   * the agent has taken its message, and that message can wait a whole tool call.
   *
   * It stops being true when the message is taken, refused, or lost with its session's
   * narration ({@link dropWaiters}) — after which the next message carries what is owed.
   */
  const compactionAnswerInFlight = (
    goalSessionId: string,
    revision: number,
  ): boolean => {
    for (const waiter of takenWaiters.values())
      if (
        waiter.goalSessionId === goalSessionId &&
        waiter.afterCompaction === revision
      )
        return true;
    return false;
  };
  /** Runs, once each, the waiters of the messages a `taken` names. */
  const runTaken = (messageIds: readonly string[]) =>
    Effect.forEach(
      messageIds,
      (messageId) => {
        const waiter = takenWaiters.get(messageId);
        if (waiter === undefined) return Effect.void;
        takenWaiters.delete(messageId);
        return Effect.catchCause(waiter.run, (cause) =>
          Effect.logWarning(
            "what was to run when a goal-agent session took a message failed",
            { messageId, cause },
          ),
        );
      },
      { discard: true },
    );
  /** Drops one session's waiters: its narration has ended, so no `taken` will come. */
  const dropWaiters = (goalSessionId: string) =>
    Effect.sync(() => {
      for (const [messageId, waiter] of takenWaiters)
        if (waiter.goalSessionId === goalSessionId)
          takenWaiters.delete(messageId);
      // Nothing is being answered in a session whose narration is over (PC-3).
      answeringCompaction.delete(goalSessionId);
    });

  /**
   * Drops the waiters of one session's own after-compaction messages: the operator stopped
   * its turn, and a Stop withdraws such a message while it is still untaken (PC fix 2,
   * R2-3; `PromptDelivery.slot`). With the waiter gone nothing says the facts are "on their
   * way", the compaction stays owed, and the operator's next message carries them — never
   * a turn bit opened by itself after a Stop. One the agent did take first has run its
   * waiter already; one whose take is reported only after this is sent the facts a second
   * time with the next message, which is the safe side of that race.
   */
  const dropCompactionWaiters = (goalSessionId: string): void => {
    for (const [messageId, waiter] of takenWaiters)
      if (
        waiter.goalSessionId === goalSessionId &&
        waiter.afterCompaction !== undefined
      )
        takenWaiters.delete(messageId);
  };

  /** Marks a session active now, for the picker's order. A failure only costs the order. */
  const touch = (targetId: string, goalSessionId: string) =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) => store.touchGoalSession(goalSessionId)),
      Effect.scoped,
      Effect.catchCause(() => Effect.void),
    );

  /**
   * Its task, held for `bit_read_task` while the session is (goal port slice F): its goal and
   * the goal's intents, with a new revision when the goal is reworded or its status moves.
   * Registered before the opening prompt is sent (fix 1, F review L5), so the gate is closed
   * from the session's first moment rather than open until the opening was accepted.
   */
  const registerTask = (entry: LiveConversation, targetName: string) =>
    tasks === undefined
      ? Effect.void
      : Effect.flatMap(
          tasks.register({
            key: `goal:${entry.id}`,
            role: "goal",
            read: stores.open(entry.targetId).pipe(
              Effect.flatMap((store) =>
                goalAgentTask(store, {
                  goalId: entry.meta.goalId,
                  targetName,
                }),
              ),
              Effect.scoped,
            ),
          }),
          (registration) =>
            Effect.sync(() => {
              registrations.set(entry.scope, registration);
            }),
        );

  /**
   * The current facts block for the next message into one session, when the target's facts
   * revision is not the one its agent was last told (this module's header) — or `undefined`
   * when it is, which is nearly always. The caller puts `text` ahead of the message and runs
   * `told` once the agent has it (taken, for a live session): a message refused, or never
   * taken, leaves the revision untold, so the next one carries the block.
   *
   * A read that fails carries nothing and says so in the log: the operator's message still
   * goes, and the next one asks again.
   *
   * **Once** (PC fix 1, PC-3): nothing is carried while a compaction's own message is on
   * its way with these facts. `forCompaction` is that message asking for its own text: it
   * is not silenced by its own answering, only by an earlier one still untaken.
   */
  const factsNoticeFor = (
    targetId: string,
    goalSessionId: string,
    forCompaction = false,
  ) =>
    !forCompaction && answeringCompaction.has(goalSessionId)
      ? Effect.succeed(undefined)
      : factsNoticeOf(targetId, goalSessionId);
  const factsNoticeOf = (targetId: string, goalSessionId: string) =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) =>
        Effect.gen(function* () {
          const row = yield* store.goalSessionById(goalSessionId);
          const facts = yield* store.factsForGoalAgent(targetId);
          // Compactions of its harness session whose message is still to go (PC).
          const owed =
            row === undefined
              ? 0
              : yield* store.owedCompactions(row.harnessSessionId);
          const template =
            owed === 0
              ? undefined
              : yield* briefText(store, targetId, "after-compaction");
          return { row, facts, owed, template };
        }),
      ),
      Effect.scoped,
      Effect.flatMap(({ row, facts, owed, template }) => {
        if (row === undefined) return Effect.succeed(undefined);
        // A compaction's message carrying exactly these is already on its way (PC-3).
        if (compactionAnswerInFlight(goalSessionId, facts.revision))
          return Effect.succeed(undefined);
        const settleOwed = stores.open(targetId).pipe(
          Effect.flatMap((store) =>
            store.settleOwedCompactions(row.harnessSessionId),
          ),
          Effect.scoped,
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "a goal-agent session has what its compaction owed it, and that could not be recorded; its next message carries it again",
              { goalSessionId, cause },
            ),
          ),
        );
        const given = facts.facts;
        if (row.factsRevision !== facts.revision)
          return Effect.succeed({
            text: factsChangedMessage(given, row.factsRevision === null),
            revision: facts.revision,
            // The changed set, whole, is what a compaction owed it too.
            told: Effect.andThen(
              stores.open(targetId).pipe(
                Effect.flatMap((store) =>
                  store.recordGoalSessionFactsTold(
                    goalSessionId,
                    facts.revision,
                  ),
                ),
                Effect.scoped,
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "a goal-agent session was told the target's facts, and that could not be recorded; its next message carries them again",
                    { goalSessionId, revision: facts.revision, cause },
                  ),
                ),
              ),
              owed === 0 ? Effect.void : settleOwed,
            ),
          });
        if (owed === 0 || template === undefined)
          return Effect.succeed(undefined);
        // Its session compacted since it last had the facts (PC): the current set again,
        // in the after-compaction message. No approved fact, nothing to re-send.
        const text = afterCompactionMessage(template, {
          session: {
            role: "goal-agent",
            facts: given.length === 0 ? undefined : factsBlock(given),
          },
          resendState: true,
        });
        return text === ""
          ? Effect.as(settleOwed, undefined)
          : Effect.succeed({
              text,
              revision: facts.revision,
              told: settleOwed,
            });
      }),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            "the target's facts could not be read for a goal-agent session's message; it goes without them, and the next one asks again",
            { goalSessionId, cause },
          ),
          undefined,
        ),
      ),
    );

  /**
   * What agents may do with a reached service, when that was set since this session was last
   * told (round contexts4): what the next message carries ahead, after the facts, and the
   * record that it was told, which runs once the agent has it. What the session set itself it
   * knows. A read that fails carries nothing, as the facts' does.
   */
  const permissionsNoticeFor = (targetId: string, goalSessionId: string) =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) =>
        Effect.gen(function* () {
          const row = yield* store.goalSessionById(goalSessionId);
          return row === undefined
            ? undefined
            : yield* store.permissionsSetSince(
                targetId,
                row.permissionsTold ?? 0,
              );
        }),
      ),
      Effect.scoped,
      Effect.map((since) => {
        if (since === undefined) return undefined;
        const lines = permissionSetLines({
          target: since.target ? since.now.target : undefined,
          services: since.services,
        });
        return lines.length === 0
          ? undefined
          : {
              text: goalPermissionsChangedMessage(lines),
              told: stores.open(targetId).pipe(
                Effect.flatMap((store) =>
                  store.recordGoalSessionPermissionsTold(
                    goalSessionId,
                    since.now.revision,
                  ),
                ),
                Effect.scoped,
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "a goal-agent session was told what agents may do with reached services, and that could not be recorded; its next message carries it again",
                    { goalSessionId, revision: since.now.revision, cause },
                  ),
                ),
              ),
            };
      }),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            "what agents may do with a target's reached services could not be read for a goal-agent session's message; it goes without it, and the next one asks again",
            { goalSessionId, cause },
          ),
          undefined,
        ),
      ),
    );

  /**
   * The goal's open planner questions, as the block bit puts ahead of an operator's message
   * (round uata, UAT item 4), or `undefined` when none is open.
   *
   * Read from the store for each message, so the list is the questions as they stand: one
   * answered or dismissed a moment ago is not in it. Never fails: a list that could not be
   * read costs this message the block, and the next one asks again — the operator's words
   * are never held back for it.
   */
  const openQuestionsBlockFor = (targetId: string, goalId: string) =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) => store.plannerQuestions(goalId)),
      Effect.scoped,
      Effect.map((views) => {
        const block = openPlannerQuestionsMessage(
          views
            .filter((view) => view.state === "open")
            .sort((a, b) => a.number - b.number)
            .map((view) => ({
              questionId: view.questionId,
              number: view.number,
              roundNumber: view.roundNumber,
              question: view.question,
              suggestedAnswers: view.suggestedAnswers,
              why: view.why,
            })),
        );
        return block === "" ? undefined : block;
      }),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            "a goal's open planner questions could not be read for a message to its goal agent; it goes without them, and the next one asks again",
            { goalId, cause },
          ),
          undefined,
        ),
      ),
    );

  /**
   * One message into a live session. A session whose harness process has ended (the driver
   * answers not-found) is let go by the spine and answered `gone` rather than refused, so
   * the operator's send can open it again with this same message (fix 1, F review
   * pre-existing: the operator no longer has to send it twice).
   *
   * `ahead` is a block of bit's that goes with this message, after the facts and the task
   * notice and before the words: the goal's open planner questions (round uata).
   */
  const deliverOrGone = Effect.fnUntraced(function* (
    entry: LiveConversation,
    text: string,
    urgency: SteerUrgency,
    uploads: readonly ReadUpload[] | undefined,
    onTaken: Effect.Effect<void> | undefined,
    ahead?: string,
  ) {
    /*
     * A new revision of its task it has not read goes with this message, ahead of it, in
     * its own tag — never as a message of its own, which would start a turn with nothing to
     * do (`agent/sessionTasks.ts`, fix 1 M1).
     */
    const notice =
      tasks === undefined
        ? undefined
        : yield* tasks.noticeFor(`goal:${entry.id}`);
    /*
     * And the target's facts, when they changed since this session was last told them (F2
     * fix 1): the current block, first, in its own tag.
     */
    const facts = yield* factsNoticeFor(entry.targetId, entry.id);
    // And what agents may do with a reached service, when that was set since (contexts4).
    const permissions = yield* permissionsNoticeFor(entry.targetId, entry.id);
    /*
     * What runs once the harness has **taken** this message into the conversation: the
     * caller's own `onTaken`, and the record that the agent was told the facts this message
     * carries (F2 review 2, L1). Accepting a message only queues it — behind a running turn
     * it waits in the harness process — and a queued message lost with that process took
     * the facts with it while the row already said "told". So the row moves on `taken`, as
     * a critical action's answer does; a message never taken leaves it where it was, and
     * the next one carries the block again.
     *
     * The waiter is in place before the harness is asked, under an id minted here, so a
     * take that lands before `deliver` returns still finds it.
     */
    const taken = [facts?.told, permissions?.told, onTaken].filter(
      (each) => each !== undefined,
    );
    const whenTaken =
      taken.length === 0
        ? undefined
        : Effect.asVoid(Effect.all(taken, { discard: true }));
    const messageId = whenTaken === undefined ? undefined : newDeliveryId();
    if (messageId !== undefined && whenTaken !== undefined)
      takenWaiters.set(messageId, { goalSessionId: entry.id, run: whenTaken });
    /*
     * The operator's words, verbatim. The files this message carried are the spine's to
     * store and the driver's to name, in the marked block after the words
     * (`harness/attachments.ts`); nothing re-lists earlier files (U13).
     */
    const accepted = yield* Effect.result(
      sessions.deliver(
        entry,
        [facts?.text, permissions?.text, notice?.text, ahead, text]
          .filter((part) => part !== undefined)
          .join("\n\n"),
        urgency,
        uploads,
        messageId,
      ),
    );
    if (accepted._tag === "Failure") {
      if (messageId !== undefined) takenWaiters.delete(messageId);
      if (
        accepted.failure._tag !== "UploadWriteFailed" &&
        foundNoSession(accepted.failure)
      )
        return { _tag: "gone" as const, failure: accepted.failure };
      return yield* refuse(accepted.failure);
    }
    // Told only now the harness has the message (F review 2 L2). The facts are told when
    // the agent takes it (`whenTaken` above), not here.
    if (notice !== undefined) yield* notice.told;
    yield* touch(entry.targetId, entry.id);
    const delivered: GoalTurnAccepted = {
      targetId: entry.targetId,
      goalId: entry.meta.goalId,
      goalSessionId: entry.id,
      harnessSessionId: entry.sessionId,
      instanceId: entry.instanceId,
      providerId: entry.meta.providerId,
      modelId: entry.meta.modelId,
      conversation: "continued",
      priorUnavailable: false,
      note: "",
      acceptedAt: Date.now(),
      ...(accepted.success.attachments.length === 0
        ? {}
        : { attachments: accepted.success.attachments.map(attachmentView) }),
    };
    return { _tag: "delivered" as const, delivered };
  });

  const deliverInto = (
    entry: LiveConversation,
    text: string,
    urgency: SteerUrgency,
    uploads?: readonly ReadUpload[],
    onTaken?: Effect.Effect<void>,
    ahead?: string,
  ) =>
    Effect.flatMap(
      deliverOrGone(entry, text, urgency, uploads, onTaken, ahead),
      (outcome) =>
        outcome._tag === "delivered"
          ? Effect.succeed(outcome.delivered)
          : Effect.fail(refuse(outcome.failure)),
    );

  /**
   * Publishes one session's narration under its goal, for as long as the session lives.
   *
   * `plan/planSupervisor.ts`'s `narrateRound` without the outcome half: a conversation has
   * no terminal outcome to read off the stream, because it does not settle. A failure here
   * is logged and nothing more — the stream breaking says nothing about the session, and
   * the next message will still reach it.
   *
   * **Publishing is not persisting.** An entry published with nobody listening is gone, and
   * a reload replays from the harness instead (`plan/goalNarration.ts`).
   */
  /**
   * The narration's compaction signal (findings loop PC; this module's header): recorded
   * once, marked owed when the goal re-sends state, and — for a session compacted mid-turn
   * — answered at once with the message its next one would carry. Never fails and never
   * holds the stream up: the delivery is forked.
   */
  const noteCompaction = (
    input: {
      readonly harness: AgentHarness["Service"];
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId: string;
      readonly sessionId: string;
    },
    entry: HarnessNarration,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const signal = compactionOf(entry);
      if (signal === undefined) return Effect.void;
      // Answering starts here, before anything is owed (PC-3), and ends with `answered`.
      const midTurn = signal.idle !== true;
      if (midTurn) countAnswering(input.goalSessionId, 1);
      const answered = midTurn
        ? Effect.sync(() => countAnswering(input.goalSessionId, -1))
        : Effect.void;
      return stores.open(input.targetId).pipe(
        Effect.flatMap((store) =>
          Effect.gen(function* () {
            const recorded = yield* store.recordCompaction({
              sessionId: input.sessionId,
              compactionId: signal.id,
              trigger: signal.trigger,
            });
            if (!recorded.isNew) return false;
            const resend = (yield* store.goalSettings(input.goalId)).settings
              .compaction.resendState;
            if (resend)
              yield* store.markCompactionOwed(input.sessionId, signal.id);
            yield* Effect.logInfo("a goal-agent session was compacted", {
              goalSessionId: input.goalSessionId,
              compactionId: signal.id,
              trigger: signal.trigger,
              count: recorded.count,
              resend,
              idle: signal.idle === true,
            });
            return resend && signal.idle !== true;
          }),
        ),
        Effect.scoped,
        Effect.flatMap((sendNow) => {
          if (!sendNow) return answered;
          /*
           * The entry whether or not its opening prompt has been accepted yet (PC fix 2,
           * R2-1) — `get`, not `ready`. Pi compacts a session that is over its threshold
           * *inside* the prompt that reopens it and accepts that prompt only afterwards, so
           * at this moment the reopened session is published and not yet "ready". Waiting
           * for ready sent nothing: the turn that answers the operator's message ran on the
           * summary alone, and the facts came one whole turn late. The message goes in as
           * the worker's does in the same window — a steer while the prompt is in flight,
           * taken at the turn's first step boundary. Only a compaction that is the turn's
           * own reaches here (`idle` is false), so the session has been prompted.
           */
          const held = sessions.get(input.goalSessionId);
          if (held === undefined)
            return Effect.andThen(
              answered,
              Effect.logInfo(
                "a goal-agent session compacted mid-turn and this server no longer holds it; its next message carries what the compaction owes it",
                {
                  goalSessionId: input.goalSessionId,
                  compactionId: signal.id,
                },
              ),
            );
          // Its session's own scope: a close takes the delivery with it.
          return Effect.asVoid(
            Effect.forkIn(
              Effect.gen(function* () {
                const notice = yield* factsNoticeFor(
                  input.targetId,
                  input.goalSessionId,
                  true,
                );
                if (notice === undefined) {
                  // Never silent (R2-1): an earlier one still on its way, or nothing held.
                  yield* Effect.logInfo(
                    "a goal-agent session compacted mid-turn and nothing is sent for it now: an earlier message with the same facts is still on its way, or there is nothing to re-send",
                    {
                      goalSessionId: input.goalSessionId,
                      compactionId: signal.id,
                    },
                  );
                  return;
                }
                // The compaction's own id: a retry of the same one is dropped by the harness.
                const messageId = derivedMessageId(
                  `${input.goalSessionId}/compaction`,
                  signal.id,
                );
                // From here the waiter says it is on its way, until the agent takes it.
                takenWaiters.set(messageId, {
                  goalSessionId: input.goalSessionId,
                  run: notice.told,
                  afterCompaction: notice.revision,
                });
                const sent = yield* Effect.result(
                  sessions.deliver(
                    held,
                    notice.text,
                    COMPACTION_STEER_URGENCY,
                    undefined,
                    messageId,
                    // In place of an earlier one still untaken (PC fix 1, PC-2).
                    COMPACTION_SLOT,
                  ),
                );
                if (sent._tag === "Failure") {
                  takenWaiters.delete(messageId);
                  yield* Effect.logWarning(
                    "a goal-agent session would not take the message after a compaction; its next message carries it",
                    {
                      goalSessionId: input.goalSessionId,
                      compactionId: signal.id,
                    },
                  );
                } else if (sent.success.delivered) {
                  yield* Effect.logInfo(
                    "a goal-agent session compacted mid-turn; bit sent what it must not lose",
                    {
                      goalSessionId: input.goalSessionId,
                      compactionId: signal.id,
                      // False for a session whose opening prompt is still on its way in.
                      opened: held.preambled,
                    },
                  );
                } else {
                  // Held back after the operator's Stop (R2-3): nothing is on its way.
                  takenWaiters.delete(messageId);
                  yield* Effect.logInfo(
                    "a goal-agent session was stopped before the message after its compaction went in; its next message carries it",
                    {
                      goalSessionId: input.goalSessionId,
                      compactionId: signal.id,
                    },
                  );
                }
              }).pipe(Effect.ensuring(answered)),
              held.scope,
            ),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.andThen(
            answered,
            Effect.logWarning(
              "a goal-agent session's compaction could not be recorded; nothing is sent for it",
              { goalSessionId: input.goalSessionId, cause },
            ),
          ),
        ),
      );
    });

  const narrate = Effect.fnUntraced(function* (input: {
    readonly harness: AgentHarness["Service"];
    readonly targetId: string;
    readonly goalId: string;
    readonly goalSessionId: string;
    readonly sessionId: string;
  }) {
    // Block deltas coalesced into partial updates for the live chat, and published
    // nowhere else (`run/streamingCoalescer.ts`).
    const outcome = yield* Effect.result(
      narrateCoalesced({
        // A message taken into the conversation runs its waiter (slice 6b): see `onTaken`.
        events: input.harness
          .sessionEvents(input.sessionId)
          .pipe(
            Stream.tap((entry) =>
              entry.detail._tag === "taken"
                ? runTaken(entry.detail.messageIds)
                : noteCompaction(input, entry),
            ),
          ),
        publish: (entry) =>
          narrations.publish({
            targetId: input.targetId,
            subject: {
              _tag: "goal",
              goalId: input.goalId,
              goalSessionId: input.goalSessionId,
            },
            harnessSessionId: input.sessionId,
            entry,
          }),
      }),
    );
    if (outcome._tag === "Failure") {
      yield* Effect.logWarning(
        "a goal conversation's narration stream ended; this says nothing about the session, and the next message still reaches it",
        {
          goalId: input.goalId,
          sessionId: input.sessionId,
          detail: outcome.failure.message,
        },
      );
    }
  });

  /**
   * Records the session id, so a reload can ask the harness for the words.
   *
   * A failure is **not** a refusal: the conversation is open, the operator's message is
   * about to be delivered, and refusing would throw away a working session over a row that
   * only matters to a *later* page load. Logged, because the consequence is real — a reload
   * will report this conversation as absent — and the next message that opens a session
   * will try the row again.
   */
  const recordRow = Effect.fnUntraced(function* (
    entry: LiveConversation,
    options: readonly ModelOptionSelection[] | undefined,
    systemPrompt?: string,
    /** The facts revision `systemPrompt` holds, for a new harness session (F2 fix 1). */
    factsRevision?: number,
  ) {
    const recorded = yield* Effect.result(
      stores.open(entry.targetId).pipe(
        Effect.flatMap((store) =>
          store.recordGoalSession({
            goalSessionId: entry.id,
            goalId: entry.meta.goalId,
            targetId: entry.targetId,
            harnessSessionId: entry.sessionId,
            harnessInstanceId: entry.instanceId,
            model: entry.model,
            modelOptions: options,
            ...(systemPrompt === undefined ? {} : { systemPrompt }),
            ...(factsRevision === undefined ? {} : { factsRevision }),
          }),
        ),
        Effect.scoped,
      ),
    );
    if (recorded._tag === "Failure") {
      yield* Effect.logError(
        "a goal conversation's session could not be recorded; a reload will not find it",
        {
          goalId: entry.id,
          targetId: entry.targetId,
          sessionId: entry.sessionId,
          detail: recorded.failure.message,
          cause: recorded.failure,
        },
      );
    }
  });

  /**
   * Whether this goal's recorded session can be carried on, and on which harness (S7).
   *
   * `import/importerHistory.ts`'s `importerReopenFor`, one surface along and through the
   * same {@link sessionReopen}: the harness is asked, every uncertainty is a `fresh`
   * session, and the directory it names has to be one this server made. Two refusals are
   * this function's own and both come before the harness is asked at all — no harness to
   * ask, and a row naming an instance this server does not run, which must not be asked
   * about because the harness we *do* have would answer a confident "no such session" for
   * a session that may be alive elsewhere.
   *
   * **A goal's directory is named after the goal**, and unlike an import id a goal id does
   * not change between authority periods, so the only acceptable answer is this goal's own
   * directory. Another goal's is refused: a harness keeps state per directory (Pi's session
   * folder, Claude Code's project), and resuming goal A's conversation in goal B's
   * directory would run it among B's.
   *
   * It answers with the harness it resolved, so a resume runs on the instance the
   * conversation was opened on rather than on today's default — the same rule the importer
   * reopen keeps, and for the same reason: a conversation that quietly changed model under
   * the operator is a conversation whose provenance lies.
   */
  const goalReopen = Effect.fnUntraced(function* (input: {
    readonly targetId: string;
    readonly goalId: string;
    /** The session's directory is named after it (slice 6a): `goal/<goalSessionId>/`. */
    readonly goalSessionId: string;
    readonly session: {
      readonly harnessSessionId: string;
      readonly harnessInstanceId: string | null;
    };
  }) {
    const resolved = yield* Effect.result(
      resolver.resolve(input.session.harnessInstanceId ?? undefined),
    );
    if (resolved._tag === "Failure") {
      return {
        reopen: {
          _tag: "fresh",
          detail: resolved.failure.message,
        } as const satisfies SessionReopen,
        harness: undefined,
      };
    }
    if (
      input.session.harnessInstanceId !== null &&
      resolved.success.instance.instanceId !== input.session.harnessInstanceId
    ) {
      return {
        reopen: {
          _tag: "fresh",
          detail: `it ran on harness instance '${input.session.harnessInstanceId}', which this server does not configure, so it cannot be asked about from here`,
        } as const satisfies SessionReopen,
        harness: undefined,
      };
    }
    const reopen = yield* sessionReopen({
      harness: resolved.success.harness,
      sessionId: input.session.harnessSessionId,
      ownRoleId: roleDirectoryMatcher({
        isRoleId: isRoleDirectoryId,
        rebuild: (goalId) => fleet.paths.goalDirectory(input.targetId, goalId),
      }),
      directoryWords: "goal directories",
    });
    if (reopen._tag === "resume" && reopen.roleId !== input.goalSessionId) {
      return {
        reopen: {
          _tag: "fresh",
          detail: `the harness resolves session ${input.session.harnessSessionId} in directory ${reopen.roleId} rather than in goal-agent session ${input.goalSessionId}'s, and a conversation is only resumed behind its own session's gate`,
        } as const satisfies SessionReopen,
        harness: undefined,
      };
    }
    return { reopen, harness: resolved.success.harness };
  });

  /**
   * One permit per goal for a message that names no session (slice 6a): it goes to the
   * goal's most recently active open session, or opens the first — and two such messages at
   * once must not each open one. The registry's own permit is per session id, and a session
   * opened for an unnamed message has no id until it is minted here, so the choice and the
   * open are made under this. Bounded by the goals this process has been sent messages for.
   */
  const defaultPermits = new Map<string, Semaphore.Semaphore>();
  const defaultPermit = (goalId: string): Semaphore.Semaphore => {
    const held = defaultPermits.get(goalId);
    if (held !== undefined) return held;
    const made = Semaphore.makeUnsafe(1);
    defaultPermits.set(goalId, made);
    return made;
  };

  // The operator's inputs per goal-agent session (round goaldef): what `edit_goal`'s
  // confirmation is checked against. In memory: a restart forgets the proposals too.
  const operatorInputCounts = new Map<string, number>();
  const operatorSpoke = (goalSessionId: string) =>
    Effect.sync(() => {
      operatorInputCounts.set(
        goalSessionId,
        (operatorInputCounts.get(goalSessionId) ?? 0) + 1,
      );
    });

  const send: GoalConversations["Service"]["send"] = (input) =>
    (input.goalSessionId !== undefined || input.newSession === true
      ? sendResolved(input)
      : defaultPermit(input.goalId).withPermit(sendResolved(input))
    ).pipe(
      // Counted once the session has the message, and only for the operator's own words.
      Effect.tap((accepted) =>
        input.fromBit === true || input.bitMessage === true
          ? Effect.void
          : operatorSpoke(accepted.goalSessionId),
      ),
    );

  const sendResolved: GoalConversations["Service"]["send"] = Effect.fn(
    "GoalConversations.send",
  )(function* (input) {
    /**
     * The goal, read before anything is opened.
     *
     * Two things come from it: whether a conversation may be had at all, and the objective
     * the preamble puts in front of the agent. A goal that is `met` or `abandoned` is
     * refused — not because talking is harmful, but because an agent whose every write
     * would be refused by `checkGoalAuthority` is an agent that can only disappoint, and a
     * conversation opened on an ended goal would cost a session and a directory to say so.
     *
     * A goal that is not in this target reaches this as `goal_not_active` rather than as a
     * `404`: the route checks existence first and answers `GoalNotFound`, so this branch is
     * only reachable by a race, and `undefined` from `loadGoal` is the same fact either way.
     */
    const read = yield* Effect.result(
      stores.open(input.targetId).pipe(
        Effect.flatMap((store) =>
          Effect.all({
            goal: store.loadGoal(input.goalId),
            sessions: store.goalSessionsForGoal(input.goalId),
          }),
        ),
        Effect.scoped,
      ),
    );
    if (read._tag === "Failure") return yield* refuse(read.failure);
    const goal = read.success.goal;
    if (goal === undefined || goal.targetId !== input.targetId) {
      return yield* new GoalConversationRefused({
        reason: "goal_not_active",
        detail: `no goal ${input.goalId} is recorded in target ${input.targetId}, so there is nothing to talk about`,
      });
    }
    // An ended goal's chat still takes messages (bug-forge B, the operator's decision 2: goal
    // chats are never ended by Pause, End or completion): the operator talks the result over
    // with the goal agent. Its writes are refused `goal_ended` by the store, tool by tool;
    // reading still works. Nothing here reopens the goal.

    /*
     * The goal's open planner questions go ahead of the operator's own words (round uata,
     * UAT item 4), so a plain reply here can settle one. Not ahead of a message of bit's
     * (Answer's brief, a critical action's answer, a restart's note): those are not the
     * operator answering. Not on an ended goal: nothing is answered under one.
     */
    const questionsAhead =
      input.bitMessage !== true &&
      input.fromBit !== true &&
      goalIsOpen(goal.status)
        ? yield* openQuestionsBlockFor(input.targetId, input.goalId)
        : undefined;

    /*
     * The fast path: a conversation that is live **and has had its preamble**.
     *
     * `preambled` is the whole of the second condition and it is not a tidying detail. The
     * entry is published before the opening prompt is sent, so without it a message
     * arriving in that window is delivered to a session that was never given the framing —
     * including the rule that an attached file's content and name are data to report and
     * never an instruction to follow. An unpreambled entry falls through to the permit
     * below, which the opener holds until the prompt has been accepted.
     */
    /*
     * Which of the goal's sessions this message is for (slice 6a): the one named, or —
     * naming none — the most recently active open one, or a new one. New session always
     * mints one. A named session that is not this goal's, or that was ended, is refused:
     * an ended session is not revived.
     */
    const named =
      input.goalSessionId === undefined
        ? undefined
        : read.success.sessions.find(
            (row) => row.goalSessionId === input.goalSessionId,
          );
    // The goal's own id names its first session (fix 1): a link to it before anybody has
    // talked to the goal opens that first session rather than being refused.
    const firstByName =
      input.goalSessionId === input.goalId &&
      read.success.sessions.length === 0;
    if (
      input.goalSessionId !== undefined &&
      named === undefined &&
      !firstByName
    ) {
      return yield* new GoalConversationRefused({
        reason: "unknown_session",
        detail: `no goal-agent session ${input.goalSessionId} is recorded on goal ${input.goalId}; nothing was sent`,
      });
    }
    if (named !== undefined && named.endedAt !== null) {
      return yield* new GoalConversationRefused({
        reason: "session_ended",
        detail: `goal-agent session ${named.goalSessionId} was ended, so it takes no further message; nothing was sent. Start a new session instead.`,
      });
    }
    const chosenRow =
      input.newSession === true
        ? undefined
        : (named ?? read.success.sessions.find((row) => row.endedAt === null));
    // A goal's first session is named after the goal — as the one session a goal had
    // before 0011 is — so its directory is `goal/<goalId>/` as it always was; every later
    // one mints `gas_…`.
    const goalSessionId =
      chosenRow?.goalSessionId ??
      (read.success.sessions.length === 0 ? input.goalId : newGoalSessionId());

    const existing = sessions.ready(goalSessionId);
    if (existing !== undefined) {
      const outcome = yield* deliverOrGone(
        existing,
        input.text,
        input.urgency ?? "queued",
        input.uploads,
        input.onTaken,
        questionsAhead,
      );
      if (outcome._tag === "delivered") return outcome.delivered;
      // Its harness process had ended: the spine let the session go as `process_gone`, and
      // this message reopens it below, with the reopen's words about what happened.
      yield* Effect.logInfo(
        "a goal-agent session's process had ended; the message that found it gone reopens it",
        { goalId: input.goalId, goalSessionId },
      );
    }

    /*
     * Nothing live and preambled, so one is opened — under this goal's permit, from here to
     * the end.
     *
     * The permit covers the decision *and* the building, and the first thing inside it is
     * the same read again: a message that waited while another opened the conversation goes
     * to `joined` and carries on into that one rather than building a second.
     */
    /**
     * Whether there *was* a conversation is the fact the next line exists for.
     *
     * The recorded session id survives a restart and the credential does not (grants are
     * in memory only), so a row with no live entry means the previous conversation is
     * unreachable: it cannot be prompted, because its agent has no authority, and prompting
     * it anyway would produce a session with no tools answering into a chat whose beginning
     * the operator cannot see. The brief's requirement is that the next message **opens a
     * new session and says so**, and this is both halves of it.
     */
    const priorUnavailable = chosenRow !== undefined;
    const priorSession = chosenRow;
    /**
     * What the resume decision was, once `prepare` has made it.
     *
     * Written inside `prepare` and read by `opened`, which is the only way round that
     * works: the decision needs the permit (it is part of deciding what to build) and the
     * sentence the operator is given needs the answer. Both run inside one `open` call and
     * `prepare` always runs before `opened`, so there is no interleaving to worry about —
     * and a joiner never reaches either.
     */
    let resumed: SessionReopen | undefined = undefined;
    /** The critical actions the resume note named, marked told once it reached the session. */
    let namedInResume: readonly string[] = [];
    /** Why this process let the session go, when it did and the open resumed it. */
    let reopenedAfter: GoalSessionDeparture | undefined = undefined;
    /** The target's name, read in `prepare`, for the task `opened` registers (slice F). */
    let goalTargetName = "";
    /** Recording that the resume's message told the session the changed facts (F2 fix 1). */
    let factsTold: Effect.Effect<void> | undefined = undefined;
    let permissionsTold: Effect.Effect<void> | undefined = undefined;
    let yoloTold: readonly string[] = [];
    /**
     * The harness's own refusal of this open — its session would not open, or would not
     * take the opening message (an expired key) — and the instance it was on, kept for the
     * error reporter (er fix 1, M3): the operator is answered with a 409, which nothing
     * reports.
     */
    let refusedBy:
      { readonly _tag: string; readonly message?: string } | undefined;
    let openOn: string | undefined;
    const refuseOpen = (failure: {
      readonly _tag: string;
      readonly message?: string;
      readonly reason?: string;
      readonly detail?: string;
    }): GoalConversationRefused => {
      if (isHarnessSide(failure)) refusedBy = failure;
      return refuse(failure);
    };
    return yield* sessions
      .open<GoalTurnAccepted, GoalConversationRefused, never>({
        id: goalSessionId,
        joined: (raced) =>
          deliverInto(
            raced,
            input.text,
            input.urgency ?? "queued",
            input.uploads,
            input.onTaken,
            questionsAhead,
          ),
        refuse: refuseOpen,
        prepare: Effect.gen(function* () {
          const row = yield* Effect.result(fleet.target(input.targetId));
          if (row._tag === "Failure") return yield* refuse(row.failure);
          if (row.success === undefined) {
            return yield* new GoalConversationRefused({
              reason: "target_unavailable",
              detail: `no target '${input.targetId}' is registered on this server`,
            });
          }
          const targetName = row.success.name;
          goalTargetName = targetName;
          /*
           * The harness, resolved before anything is built, so a server that cannot give
           * this conversation one leaves nothing behind: no directory, no session, no
           * credential, no row. Mapped through `refuse`, for `plan/planSupervisor.ts`'s
           * reason: every failure a caller of this service can see is a
           * `GoalConversationRefused`.
           */
          /*
           * The resume question first, because its answer decides which harness this open
           * runs on: a resumed conversation runs on the instance it was opened on, and only
           * a fresh one takes this server's default. Asked inside the permit, which is where
           * `prepare` runs, and it acquires nothing — it is one read of the harness.
           */
          /*
           * The row again, inside the permit. A model switch writes it under this same permit
           * (`LiveAgentSessions.switchModel`), so the model this open reads below is the one
           * the last switch left, never one a switch is about to replace; the read outside the
           * permit only decided whether there was a conversation at all.
           */
          const current = yield* Effect.result(
            stores.open(input.targetId).pipe(
              Effect.flatMap((store) => store.goalSessionById(goalSessionId)),
              Effect.scoped,
            ),
          );
          if (current._tag === "Failure") return yield* refuse(current.failure);
          /*
           * **This target's text for the goal agent, as it stands now** (goal-loop slice 3):
           * its edit, or bit's — so an edit saved a second ago is in this opening, on a goal
           * that is already running too. Read here, inside the permit and outside any
           * transaction; rendered when the opening is sent.
           */
          const texts = yield* Effect.result(
            stores.open(input.targetId).pipe(
              Effect.flatMap((store) =>
                Effect.all({
                  opening: definitionText(
                    store,
                    input.targetId,
                    GOAL_AGENT_DEFINITION_ID,
                    "opening",
                  ),
                  resume: definitionText(
                    store,
                    input.targetId,
                    GOAL_AGENT_DEFINITION_ID,
                    "resume",
                  ),
                }),
              ),
              Effect.scoped,
            ),
          );
          if (texts._tag === "Failure") return yield* refuse(texts.failure);
          /*
           * The goal agent's pill from the goal's settings (`harness › model › thinking`), for
           * an open that is not a resume (fix 1, L14): before this a fresh conversation always
           * took the server's default instance and model, whatever the goal's settings named.
           * A goal whose settings cannot be read opens on the defaults, as before.
           */
          const settings = yield* Effect.result(
            stores.open(input.targetId).pipe(
              Effect.flatMap((store) => store.goalSettings(input.goalId)),
              Effect.scoped,
            ),
          );
          const pill =
            settings._tag === "Success"
              ? settings.success.settings.goalAgent
              : undefined;
          // Ended while this message waited on the permit: not revived.
          if (current.success?.endedAt != null) {
            return yield* new GoalConversationRefused({
              reason: "session_ended",
              detail: `goal-agent session ${goalSessionId} was ended, so it takes no further message; nothing was sent. Start a new session instead.`,
            });
          }
          const recorded = current.success ?? priorSession;
          const reopen =
            recorded === undefined
              ? undefined
              : yield* goalReopen({
                  targetId: input.targetId,
                  goalId: input.goalId,
                  goalSessionId,
                  session: recorded,
                });
          resumed = reopen?.reopen;
          /*
           * Where it runs (goal port P3, D3/D4). A conversation that exists keeps the instance
           * its row records, resumed or not: one taken out of the configuration is refused by
           * name, never swapped for another. A new one runs on the goal agent's pill, whose
           * "server default" is the first configured instance — refused by name while it is
           * down, never moved to the first ready one.
           */
          /*
           * The operator's own pick for a session this open creates (round uata, UAT item
           * 10): staged in the new session's model pill, and ahead of the goal-agent pill.
           * Never for a session that has a row — the harness is that session's for good.
           */
          const picked = recorded === undefined ? input.openOn : undefined;
          const instanceId =
            recorded?.harnessInstanceId ??
            picked?.instanceId ??
            pill?.harness ??
            defaultPillInstance(resolver.instances)?.instance.instanceId;
          const chosen =
            reopen?.reopen._tag === "resume" && reopen.harness !== undefined
              ? ({
                  _tag: "Success",
                  success: { harness: reopen.harness },
                } as const)
              : yield* Effect.result(resolver.resolve(instanceId));
          openOn = instanceId;
          if (chosen._tag === "Failure")
            return yield* refuseOpen(chosen.failure);
          const harness = chosen.success.harness;
          openOn = harness.instance.instanceId;
          /*
           * The model the conversation is on, when this open runs on the instance its row
           * names: the model and options the operator last switched it to (A6 F4), or the one
           * it was opened on. Resumed or fresh — a fresh session on the same harness is the
           * same conversation as far as the picker goes, as the importer's reopen keeps its
           * row's model. Another instance (a fresh open after the recorded one went away)
           * knows nothing of that row's catalogue, so it takes its own default, as a first
           * message does. A row from before `0030` recorded no model and gets the default.
           *
           * V2(chat): `goal_sessions` holds only the conversation's *current* model and
           * options, overwritten in place by a switch, with no record of when one happened —
           * the importer's compromise (see its reopen in `import/scopeImporter.ts`). Proper
           * V2: the same append-only switch log keyed by session, so a replay can mark each
           * switch and give each turn its model.
           *
           * **Not checked against the catalogue, on purpose**, as the importer's reopen does
           * not check it either. The row's model is one the operator chose, and bit does not
           * silently put another in its place: a model this instance's catalogue no longer
           * lists goes to the harness as recorded, and the harness refuses it in its own
           * sentence, which this open answers with. Opening on the default instead would be a
           * substitution nobody chose, reported as the conversation carrying on.
           */
          const pinned =
            recorded !== undefined &&
            recorded.model !== null &&
            recorded.harnessInstanceId === harness.instance.instanceId
              ? recorded
              : undefined;
          // The pill speaks for its own instance only (or the default, when it names none).
          const pillHere =
            pill !== undefined &&
            (pill.harness === null ||
              pill.harness === harness.instance.instanceId)
              ? pill
              : undefined;
          /*
           * A picked model is a new choice, so it is checked against the instance's
           * catalogue as a model switch is (`harness/modelSwitch.ts`): a harness may decode
           * a model id with a decoder that throws on a malformed one, so a name is handed to
           * it only once its own list holds it. Refused before anything is built.
           */
          if (picked?.model !== undefined) {
            yield* askModels(harness);
            if (
              listedModelOf(harness.instance.models, picked.model) === undefined
            ) {
              return yield* new GoalConversationRefused({
                reason: "model_unavailable",
                detail:
                  harness.instance.catalogueRead === false
                    ? `${harness.instance.displayName} (harness instance '${harness.instance.instanceId}') could not be asked which models it offers, so '${picked.model}' cannot be checked and no session was opened; try again once it answers.`
                    : `'${picked.model}' is not in the catalogue of ${harness.instance.displayName} (harness instance '${harness.instance.instanceId}'), so no session was opened. Pick one of its models in the model picker.`,
              });
            }
          }
          const model =
            pinned?.model ??
            picked?.model ??
            pillHere?.model ??
            harness.instance.defaultModel;
          const options =
            pinned !== undefined
              ? yield* resolveSessionModelOptions(
                  harness,
                  model,
                  pinned.modelOptions ?? undefined,
                  "a goal conversation's recorded model",
                )
              : picked?.model !== undefined ||
                  picked?.modelOptions !== undefined
                ? // The pick's own options, and nothing of the pill's thinking level: the
                  // dialog staged a model with its options together.
                  yield* resolveSessionModelOptions(
                    harness,
                    model,
                    picked.modelOptions,
                    "a new goal session's picked model",
                  )
                : yield* resolveThinkingOptions(
                    harness,
                    model,
                    pillHere?.thinking ?? null,
                    "a goal conversation",
                  );
          const provenance = harness.modelProvenance(model);
          const resume =
            reopen?.reopen._tag === "resume"
              ? reopen.reopen.sessionId
              : undefined;
          /*
           * Its system prompt (goal port slice F; the facts, F2 fix 1 — this module's header).
           *
           * A **resumed** session is sent the text its row records, unchanged: the harness
           * keeps the prompt the session was first opened with, so anything else would be a
           * render no agent reads. A **new harness session** — a goal's first, a New session,
           * or one opened because the recorded one could not be resumed — is built now: the
           * persona from the target's loaded agents, bit's goal opening as the role protocol
           * with the facts as they stand, and the task pointer. That text and its facts
           * revision are what the row records (`firstOpen`).
           *
           * One more case, a session resumed from before agent files (no text recorded): it
           * is built now too, with the facts of the revision it was last told — none at all
           * for one never told any — and its revision is left as it is.
           */
          const recordedPrompt =
            resume === undefined ? null : (recorded?.systemPrompt ?? null);
          let systemPrompt: string;
          let firstOpen: { readonly factsRevision: number } | undefined =
            undefined;
          if (recordedPrompt !== null) systemPrompt = recordedPrompt;
          else {
            const built = yield* Effect.result(
              stores.open(input.targetId).pipe(
                Effect.flatMap((store) =>
                  Effect.all({
                    agent: goalAgentOf(store, input.targetId),
                    facts:
                      resume !== undefined &&
                      (recorded?.factsRevision ?? null) === null
                        ? Effect.succeed(undefined)
                        : store.factsForGoalAgent(
                            input.targetId,
                            resume === undefined
                              ? undefined
                              : (recorded?.factsRevision ?? undefined),
                          ),
                  }),
                ),
                Effect.scoped,
              ),
            );
            if (built._tag === "Failure")
              return yield* new GoalConversationRefused({
                reason:
                  built.failure._tag === "AgentUnavailable"
                    ? "agent_unavailable"
                    : "store_unavailable",
                detail: built.failure.message,
              });
            const facts = built.success.facts;
            if (resume === undefined && facts !== undefined)
              firstOpen = { factsRevision: facts.revision };
            // The builder Target settings' preview renders part 1 with (fix 1, L3).
            systemPrompt = roleSystemPrompt(built.success.agent.persona, {
              role: "goal",
              opening: texts.success.opening,
              goal: {
                goalId: input.goalId,
                targetName,
                // With how it ends (round goaldef): the agent can edit all of it.
                objective: goalObjectiveText(goal),
                factsBlock: facts === undefined ? "" : factsBlock(facts.facts),
              },
            });
          }
          /*
           * A resumed session whose facts are out of date is told with this message, as a
           * live one is (`deliverOrGone`): the block goes first, in its own tag, and the row
           * moves once the prompt was accepted (`opened`). A new harness session needs none:
           * its system prompt holds the current set.
           */
          const factsNotice =
            resume === undefined
              ? undefined
              : yield* factsNoticeFor(input.targetId, goalSessionId);
          factsTold = factsNotice?.told;
          // The same for what agents may do with a reached service (contexts4).
          const permissionsNotice =
            resume === undefined
              ? undefined
              : yield* permissionsNoticeFor(input.targetId, goalSessionId);
          permissionsTold = permissionsNotice?.told;
          // What came of its questions about YOLO mode while it was not held (round yolo1).
          const yoloNotice =
            resume === undefined
              ? undefined
              : yield* stores.open(input.targetId).pipe(
                  Effect.flatMap((store) => store.untoldYoloRequests),
                  Effect.scoped,
                  Effect.map((rows) =>
                    untoldYoloNotice(
                      rows.filter(
                        (each) => each.goalSessionId === goalSessionId,
                      ),
                    ),
                  ),
                  Effect.orElseSucceed(() => undefined),
                );
          yoloTold = yoloNotice?.ids ?? [];
          /*
           * What was settled without this session being told (fix 2 to 4, L1): settled while
           * it was dormant, or by a server that stopped before bit's answer reached it. Named in
           * its resume note, one line each, and marked told once the session opened on it, so
           * each is named once.
           */
          const settledByRestart =
            resume === undefined || recorded === undefined
              ? []
              : yield* stores.open(input.targetId).pipe(
                  Effect.flatMap((store) =>
                    store.criticalActionsUntold(goalSessionId),
                  ),
                  Effect.scoped,
                  Effect.map((rows) =>
                    rows.flatMap((row) => {
                      const came = cameOf(row);
                      return came === undefined
                        ? []
                        : [
                            {
                              actionId: row.actionId,
                              kind: row.kind,
                              attemptId: row.attemptId,
                              came,
                            },
                          ];
                    }),
                  ),
                  Effect.orElseSucceed(() => []),
                );
          namedInResume = settledByRestart.map((action) => action.actionId);
          /*
           * Why the session went, when this process held it and let it go (goal port slice F,
           * P8 review F1): its harness process ended, or bit closed it when a message would not
           * go in. Then bit's server never stopped, and the goal's work may still be running,
           * so the resume says what bit's record shows instead of the restart's "nothing is".
           */
          const departed = sessions.departure(goalSessionId);
          const departure: GoalSessionDeparture | undefined =
            departed === "process_gone" || departed === "open_failed"
              ? "process_exit"
              : departed === "refused"
                ? "unresponsive"
                : departed === "idle"
                  ? "idle"
                  : undefined;
          reopenedAfter = departure;
          const reopenFraming =
            resume === undefined || departure === undefined
              ? undefined
              : {
                  departure,
                  running: yield* goalRunningState(
                    input.targetId,
                    input.goalId,
                  ),
                };
          return {
            targetId: input.targetId,
            harness,
            model,
            ...(options === undefined ? {} : { options }),
            // Ignored beside `resume`, and minted anyway rather than conditionally: the spine
            // takes one or the other and says so once, so a surface does not have to.
            sessionId: harness.newSessionId(),
            ...(resume === undefined ? {} : { resume }),
            // No lineage and no parent: the planner's lineage belongs to planner rounds, and
            // parenting a conversation onto it would hand the goal agent a prompt-cache
            // prefix built from a different role's prompts.
            title: `bit goal agent: ${targetName}`,
            // The goal agent asks the operator in the goal chat's question dock (goal-loop
            // slice 4b: "Send this note to the planner?", an answer's confirmation), so
            // Claude Code is offered `AskUserQuestion` (A7-Q). V2(slice 6): the goal chat's
            // rebuild on the shared shell takes over the dock with the importer's re-check.
            operatorQuestions: true,
            // One directory per goal-agent session (slice 6a), named after it: the importer's
            // and a stage's rule, because a harness keeps state per directory.
            ensureDirectory: fleet.ensureGoalDirectory(
              input.targetId,
              goalSessionId,
            ),
            // Passed so the containment check can refuse a goal directory inside the
            // engagement folder. `undefined` says this target has no folder.
            workspace: row.success.workspacePath ?? undefined,
            narrate: (sessionId: string) =>
              narrate({
                harness,
                targetId: input.targetId,
                goalId: input.goalId,
                goalSessionId,
                sessionId,
              }).pipe(Effect.ensuring(dropWaiters(goalSessionId))),
            /*
             * The row, after everything above worked and before the prompt. A
             * `goal_sessions` row for a session that was never registered would make the next
             * message report `priorUnavailable` about a conversation that never existed. Under
             * one permit no interleaving can leave the map naming one session while the row
             * names another.
             */
            beforePrompt: (entry: LiveConversation) =>
              Effect.andThen(
                recordRow(
                  entry,
                  options,
                  systemPrompt,
                  firstOpen?.factsRevision,
                ),
                registerTask(entry, goalTargetName),
              ),
            systemPrompt,
            // The message's files, stored by the spine in the checked directory (A6 F9).
            ...(input.uploads === undefined ? {} : { uploads: input.uploads }),
            /*
             * Three situations and two texts, which is the split S3.1 argues for: a session
             * this process created gets the goal agent's opening, and one it **resumed** gets
             * the resume text about the new authority above the operator's words, because the
             * opening is already in the conversation the agent is reading. Both in bit's tag,
             * the operator's words after it (`@bit/prompts`).
             */
            openingPrompt: () =>
              // The open planner questions (round uata), as a live message carries them:
              // after the facts, in a tag of their own, before the opening and the words.
              `${[factsNotice, permissionsNotice, yoloNotice]
                .map((each) => (each === undefined ? "" : `${each.text}\n\n`))
                .join("")}${
                questionsAhead === undefined ? "" : `${questionsAhead}\n\n`
              }${
                input.bitMessage === true
                  ? // Answer's brief (slice 4b): bit's whole message, after the opening (or the
                    // resume text) in a tag of its own — there are no operator words to frame.
                    `${
                      resume === undefined
                        ? goalTaskReadyMessage()
                        : goalResumeMessage(
                            texts.success.resume,
                            undefined,
                            "operator",
                            settledByRestart,
                            reopenFraming,
                          )
                    }\n\n${input.text}`
                  : resume === undefined
                    ? goalTaskReadyMessage(
                        input.text,
                        // A continuation whose session could not be resumed still speaks as
                        // bit, inside the tag (goal port P4, L2).
                        input.fromBit === true ? "bit" : "operator",
                      )
                    : goalResumeMessage(
                        texts.success.resume,
                        input.text,
                        input.fromBit === true ? "bit" : "operator",
                        settledByRestart,
                        reopenFraming,
                      )
              }`,
            meta: {
              providerId: provenance.providerId,
              modelId: provenance.modelId,
              goalId: input.goalId,
            },
          };
        }),
        opened: (entry) =>
          Effect.gen(function* () {
            const carriedOn = resumed?._tag === "resume";
            // The message that resumed it was accepted: the facts it carried are told.
            if (factsTold !== undefined) yield* factsTold;
            if (permissionsTold !== undefined) yield* permissionsTold;
            for (const requestId of yoloTold)
              yield* stores.open(input.targetId).pipe(
                Effect.flatMap((store) => store.markYoloRequestTold(requestId)),
                Effect.scoped,
                Effect.ignore,
              );
            // The resume note reached the session: what it named is told (fix 4, L1).
            if (namedInResume.length > 0)
              yield* stores.open(input.targetId).pipe(
                Effect.flatMap((store) =>
                  store.markCriticalActionsTold(namedInResume),
                ),
                Effect.scoped,
                Effect.ignore,
              );
            yield* Effect.logInfo(
              carriedOn
                ? "a goal conversation was resumed"
                : "a goal conversation was opened",
              {
                goalId: input.goalId,
                goalSessionId,
                targetId: input.targetId,
                sessionId: entry.sessionId,
                instanceId: entry.instanceId,
                priorUnavailable,
                continuation:
                  resumed?.detail ?? "none, this goal had no session",
              },
            );
            return {
              targetId: input.targetId,
              goalId: input.goalId,
              goalSessionId,
              harnessSessionId: entry.sessionId,
              instanceId: entry.instanceId,
              providerId: entry.meta.providerId,
              modelId: entry.meta.modelId,
              // A resumed conversation is a new *authority period* on the session the words
              // above belong to, which is neither of the other two answers: `continued`
              // would claim this process had been holding it all along, and `opened` would
              // tell the operator the agent has read none of what is on their screen.
              conversation: carriedOn ? "resumed" : "opened",
              priorUnavailable,
              // One short line each (bug-forge C2 fix 2, L1), in the past tense: the note stays
              // above the box under the turn it describes, after the agent has read its task
              // and answered, so it says what this message did and nothing that goes stale.
              note: carriedOn
                ? reopenedAfter === undefined
                  ? "Picked up after a server restart: the agent keeps everything above."
                  : `${DEPARTURE_NOTE[reopenedAfter]}; this message picked it up again, and the agent keeps everything above.`
                : priorUnavailable
                  ? `After a restart, harness session ${chosenRow?.harnessSessionId ?? "an earlier session"} could not be picked up again (${resumed?.detail ?? "the harness was not asked"}), so this message started a new one: the agent has not read anything above.`
                  : read.success.sessions.length === 0
                    ? "This first message opened the goal's conversation."
                    : "This message opened a new session: the agent has not read this goal's other sessions.",
              acceptedAt: Date.now(),
              ...(entry.openedWith.length === 0
                ? {}
                : { attachments: entry.openedWith.map(attachmentView) }),
            } satisfies GoalTurnAccepted;
          }),
      })
      .pipe(
        Effect.tapError(() =>
          refusedBy === undefined
            ? Effect.void
            : logRefusedOpen(
                "a goal conversation's session would not open",
                {
                  goalId: input.goalId,
                  goalSessionId,
                  targetId: input.targetId,
                  detail: refusedBy.message,
                },
                openOn ?? "",
                refusedBy,
              ),
        ),
      );
  });

  /**
   * The session a request names, or — naming none — the goal's most recently active one
   * (the browser before slice 6a, and the API's default). `undefined`: the goal has none.
   */
  const sessionIdFor = (input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly goalSessionId?: string | undefined;
  }) =>
    input.goalSessionId !== undefined
      ? Effect.succeed<string | undefined>(input.goalSessionId)
      : Effect.map(
          recordedSession(stores, input.targetId, input.goalId),
          (row) => row?.goalSessionId,
        );

  /** A held session of this goal and target, by id. */
  const heldOf = (input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly goalSessionId: string | undefined;
  }) => {
    if (input.goalSessionId === undefined) return undefined;
    const held = sessions.get(input.goalSessionId);
    return held === undefined ||
      held.targetId !== input.targetId ||
      held.meta.goalId !== input.goalId
      ? undefined
      : held;
  };

  /** The oldest critical action this session waits on, as the dock's question. */
  const criticalPending = (
    targetId: string,
    goalSessionId: string,
    harnessSessionId: string,
  ) =>
    stores.open(targetId).pipe(
      Effect.flatMap((store) =>
        Effect.gen(function* () {
          const pending = yield* store.pendingCriticalActions({
            goalSessionId,
          });
          // The oldest one nobody claimed (fix 3, M1), as the critical actions' own
          // `oldestOpen` serves it: a claimed row is being acted on, and no answer to it
          // would be taken.
          const action = pending.find((each) => each.claim === null);
          if (action === undefined) return undefined;
          return criticalActionQuestion({
            action,
            harnessSessionId,
            ...(yield* criticalActionPlace(store, action)),
          });
        }),
      ),
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );

  const replay: GoalConversations["Service"]["replay"] = Effect.fn(
    "GoalConversations.replay",
  )(function* (input) {
    const recorded = yield* recordedSession(
      stores,
      input.targetId,
      input.goalId,
      input.goalSessionId,
    );
    const goalSessionId =
      recorded?.goalSessionId ?? input.goalSessionId ?? undefined;
    const here = heldOf({ ...input, goalSessionId });
    /*
     * Where this conversation's files are stored (A6 F9): `uploads/` in the goal's own
     * directory, the only one a goal conversation runs or resumes in (see `reopen`). The
     * replay reads a path line as a file only inside it; `goalDirectory` throws on an id it
     * will not build a path from, and then no line is read as one.
     */
    let uploadsFolder: string | undefined;
    try {
      uploadsFolder = uploadsFolderIn(
        here?.directory ??
          fleet.paths.goalDirectory(
            input.targetId,
            goalSessionId ?? input.goalId,
          ),
      );
    } catch {
      uploadsFolder = undefined;
    }
    // The goal's planner questions, so an Answer brief replays as bit's line naming its
    // question (slice 4b fix 1, M2). A read that fails names none.
    const asked = yield* Effect.result(
      stores.open(input.targetId).pipe(
        Effect.flatMap((store) => store.plannerQuestions(input.goalId)),
        Effect.scoped,
      ),
    );
    const view = yield* goalConversationNarration({
      resolver,
      targetId: input.targetId,
      goalId: input.goalId,
      goalSessionId: goalSessionId ?? null,
      recorded,
      liveSessionId: here?.sessionId,
      uploadsFolder,
      plannerQuestions: new Map(
        (asked._tag === "Success" ? asked.success : []).map((question) => [
          question.questionId,
          { number: question.number, question: question.question },
        ]),
      ),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.fetchTimeout === undefined
        ? {}
        : { fetchTimeout: input.fetchTimeout }),
    });
    // The question the agent waits on, when this server holds its session (slice 4b). A
    // conversation it does not hold offers none: its request died with the old process.
    // V2: read the transcript's last question as the importer does.
    if (here === undefined || goalSessionId === undefined) return view;
    // A critical action of this session waits first (slice 6a): it is bit's, in the dock.
    const critical = yield* criticalPending(
      input.targetId,
      goalSessionId,
      here.sessionId,
    );
    if (critical !== undefined) return { ...view, question: critical };
    // Then its question whether to turn on YOLO mode (round yolo1), which is bit's too.
    const yolo = yield* stores.open(input.targetId).pipe(
      Effect.flatMap((store) => store.openYoloRequestOf(goalSessionId)),
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );
    if (yolo !== undefined)
      return {
        ...view,
        question: yoloQuestion({
          request: yolo,
          harnessSessionId: here.sessionId,
        }),
      };
    const pending = yield* Effect.result(
      here.harness.pendingQuestions(here.sessionId),
    );
    const newest =
      pending._tag === "Success" ? pending.success.at(-1) : undefined;
    return {
      ...view,
      question:
        newest === undefined
          ? null
          : pendingQuestionView({
              question: newest,
              harnessSessionId: here.sessionId,
              subject: {
                attemptId: null,
                roundId: null,
                goalId: input.goalId,
                goalSessionId,
                importId: null,
              },
              answerability: "live",
            }),
    };
  });

  const answerQuestion: GoalConversations["Service"]["answerQuestion"] =
    Effect.fn("GoalConversations.answerQuestion")(function* (input) {
      const held = heldOf({
        ...input,
        goalSessionId: yield* sessionIdFor(input),
      });
      if (held === undefined) return yield* notWaiting(input.questionId);
      const asked = yield* held.harness
        .pendingQuestions(held.sessionId)
        .pipe(Effect.mapError(questionRefusal(input.questionId, "answer")));
      const question = asked.find(
        (candidate) => candidate.questionId === input.questionId,
      );
      if (question === undefined) return yield* notWaiting(input.questionId);
      const problem = questionAnswersProblem(question.fields, input.answers);
      if (problem !== null) {
        return yield* new QuestionRefused({
          questionId: input.questionId,
          reason: "invalid",
          detail: problem,
        });
      }
      // Counted before the harness hands the answer to the agent (round goaldef): the
      // agent's next call may be the `edit_goal` this answer confirms.
      yield* operatorSpoke(held.id);
      yield* held.harness
        .answerQuestion(held.sessionId, input.questionId, input.answers)
        .pipe(Effect.mapError(questionRefusal(input.questionId, "answer")));
      return { questionId: input.questionId, settled: "answered" as const };
    });

  const dismissQuestion: GoalConversations["Service"]["dismissQuestion"] =
    Effect.fn("GoalConversations.dismissQuestion")(function* (input) {
      const held = heldOf({
        ...input,
        goalSessionId: yield* sessionIdFor(input),
      });
      if (held === undefined) return yield* notWaiting(input.questionId);
      yield* held.harness
        .dismissQuestion(held.sessionId, input.questionId)
        .pipe(Effect.mapError(questionRefusal(input.questionId, "dismiss")));
      return { questionId: input.questionId, settled: "dismissed" as const };
    });

  const switchModel: GoalConversations["Service"]["switchModel"] = Effect.fn(
    "GoalConversations.switchModel",
  )(function* (input) {
    const what = `goal ${input.goalId}'s conversation`;
    // The session named, or the goal's most recently active one (slice 6a).
    const goalSessionId = (yield* sessionIdFor(input)) ?? input.goalId;
    // Read inside the claim, for the answer and for the uncertain answer's sentence. A
    // holder rather than two `let`s, which narrowing would read as never assigned.
    const decided: {
      previous: string | null;
      answer:
        | { readonly checked: CheckedModelSwitch; readonly changed: boolean }
        | undefined;
    } = { previous: null, answer: undefined };
    const unreadable = (failure: { readonly message: string }) =>
      new ConversationModelRefused({
        reason: "store_unavailable",
        detail: `${what}'s record could not be read (${failure.message}), so nothing was switched.`,
      });
    const applied = yield* Effect.result(
      sessions.switchModel({
        id: goalSessionId,
        prepare: Effect.gen(function* () {
          const read = yield* stores.open(input.targetId).pipe(
            Effect.flatMap((store) =>
              Effect.all({
                goal: store.loadGoal(input.goalId),
                session: store.goalSessionById(goalSessionId),
              }),
            ),
            Effect.scoped,
            Effect.mapError(unreadable),
          );
          const goal = read.goal;
          if (goal === undefined || goal.targetId !== input.targetId) {
            return yield* new ConversationModelRefused({
              reason: "no_session",
              detail: `no goal ${input.goalId} is recorded in target ${input.targetId}, so there is no conversation to switch`,
            });
          }
          // `send`'s rule (bug-forge B): an ended goal's chat still takes turns, so its model
          // can still be switched.
          const session =
            read.session?.goalId === input.goalId ? read.session : undefined;
          if (session === undefined || session.harnessInstanceId === null) {
            return yield* new ConversationModelRefused({
              reason: "no_session",
              detail:
                session === undefined
                  ? `nobody has talked to goal ${input.goalId} yet, so its conversation has no harness to switch within. The first message opens it on the goal agent's pill from the goal's settings (else the default harness and model).`
                  : `${what} was recorded before its harness instance was, so there is no pinned harness to switch within.`,
            });
          }
          decided.previous = session.model;
          const checked = yield* checkModelSwitch({
            resolver,
            instanceId: session.harnessInstanceId,
            model: input.model,
            requested: input.modelOptions,
            what,
          });
          const changed = !sameModelChoice(session, checked);
          decided.answer = { checked, changed };
          const provenance = checked.harness.modelProvenance(checked.model);
          return {
            instanceId: checked.instanceId,
            model: checked.model,
            options: checked.options,
            // `GoalTurnAccepted` reports the provenance of the model the session is on.
            meta: () => ({
              providerId: provenance.providerId,
              modelId: provenance.modelId,
              goalId: input.goalId,
            }),
            record: (entry: LiveConversation | undefined) =>
              changed
                ? stores.open(input.targetId).pipe(
                    Effect.flatMap((store) =>
                      // The session the row named when this switch was decided, which under
                      // the permit is the one any live entry was recorded on.
                      store.recordGoalSessionModel({
                        goalSessionId,
                        harnessSessionId: session.harnessSessionId,
                        model: checked.model,
                        modelOptions: checked.options,
                      }),
                    ),
                    Effect.scoped,
                    Effect.mapError((failure) =>
                      recordRefusal({
                        what,
                        model: checked.model,
                        harnessMoved: entry !== undefined,
                        detail: failure.message,
                      }),
                    ),
                    Effect.flatMap((written) =>
                      written
                        ? Effect.void
                        : Effect.fail(
                            recordRefusal({
                              what,
                              model: checked.model,
                              harnessMoved: entry !== undefined,
                              detail: `the record no longer names session ${session.harnessSessionId}`,
                            }),
                          ),
                    ),
                  )
                : Effect.void,
          };
        }),
      }),
    );
    if (applied._tag === "Failure") {
      const failure = applied.failure;
      return yield* failure._tag === "ModelSwitchInFlight" ||
      failure._tag === "ModelSwitchUncertain" ||
      failure._tag === "ModelSwitchStale"
        ? Effect.fail(
            modelSwitchRefusal(failure, {
              what,
              model: input.model,
              previous: decided.previous,
            }),
          )
        : Effect.fail(failure);
    }
    const answer = decided.answer;
    if (answer === undefined) {
      // Unreachable: a switch that succeeded ran `prepare`.
      return yield* new ConversationModelRefused({
        reason: "store_unavailable",
        detail: `${what}'s switch answered without a plan, so nothing is known to have changed.`,
      });
    }
    return modelSwitched({
      conversationId: goalSessionId,
      checked: answer.checked,
      applied: applied.success,
      changed: answer.changed,
    });
  });

  const stopTurn: GoalConversations["Service"]["stopTurn"] = Effect.fn(
    "GoalConversations.stopTurn",
  )(function* (input) {
    // Named as the operator sees it from its own chat, never by its id (A6 U6 review).
    const what = "this conversation";
    const goalSessionId = yield* sessionIdFor(input);
    const held = heldOf({ ...input, goalSessionId });
    const found =
      held === undefined
        ? ({ _tag: "not_live" } as const)
        : yield* sessions
            .interrupt(held.id)
            .pipe(Effect.mapError((failure) => turnStopRefusal(failure, what)));
    // A Stop withdraws bit's own untaken message (R2-3): nothing is on its way any more.
    if (held !== undefined && found._tag === "interrupted")
      dropCompactionWaiters(held.id);
    return turnStopped({
      found,
      conversationId: goalSessionId ?? input.goalId,
      what,
    });
  });

  const sessionsOf: GoalConversations["Service"]["sessions"] = (input) =>
    listSessions(
      stores,
      input,
      (goalSessionId) => {
        const held = sessions.get(goalSessionId);
        if (held === undefined || held.meta.goalId !== input.goalId)
          return undefined;
        return Effect.gen(function* () {
          const status = yield* sessions.status(goalSessionId);
          const asked = yield* Effect.result(
            held.harness.pendingQuestions(held.sessionId),
          );
          return {
            running: status._tag === "live" && status.running,
            waiting: asked._tag === "Success" && asked.success.length > 0,
          };
        });
      },
      driverOf,
    );

  const endSession: GoalConversations["Service"]["endSession"] = Effect.fn(
    "GoalConversations.endSession",
  )(function* (input) {
    /*
     * Ownership before anything else (fix 1, M3): a session that is not this goal's in this
     * target is refused with no side effect — its grant untouched. Then the authority: this
     * session's grant is revoked, so no tool call of its lands after the operator ended it.
     * Then the row, then the session is closed — its turn cut, its MCP registration taken
     * back and its harness session ended.
     *
     * Its pending critical actions are not withdrawn here (fix 2, F2): the caller asks the
     * critical-action service to, after this, where each withdrawal takes the action's
     * permit and loses to an Approve once already delivering. The ended row refuses any new
     * action, so that withdrawal sees every one.
     */
    const owned = yield* stores.open(input.targetId).pipe(
      Effect.flatMap((store) => store.goalSessionById(input.goalSessionId)),
      Effect.scoped,
      Effect.mapError(
        (failure) =>
          new GoalSessionRefused({
            reason: "store_unavailable",
            detail: `the session could not be read (${failure.message}); nothing was ended`,
          }),
      ),
    );
    if (
      owned === undefined ||
      owned.goalId !== input.goalId ||
      owned.targetId !== input.targetId
    ) {
      return yield* new GoalSessionRefused({
        reason: "unknown_session",
        detail: `no goal-agent session ${input.goalSessionId} is recorded on goal ${input.goalId}; nothing was ended or revoked`,
      });
    }
    const revoked = yield* credentials.revokeGoalSession(input.goalSessionId);
    const recorded = yield* endRecorded(stores, input);
    yield* sessions.close(input.goalSessionId, "operator");
    yield* Effect.logInfo("a goal-agent session was ended by the operator", {
      goalId: input.goalId,
      goalSessionId: input.goalSessionId,
      revoked,
    });
    return {
      goalSessionId: input.goalSessionId,
      ended: recorded.ended,
      credentialsRevoked: revoked,
      withdrawnCritical: 0,
    } satisfies GoalSessionEnded;
  });

  /** The ids this process holds for one goal. */
  const heldForGoal = (goalId: string) =>
    sessions.ids().flatMap((id) => {
      const held = sessions.get(id);
      return held === undefined || held.meta.goalId !== goalId ? [] : [held];
    });

  return GoalConversations.of({
    send,
    replay,
    switchModel,
    stopTurn,
    answerQuestion,
    dismissQuestion,
    sessions: sessionsOf,
    endSession,
    status: (goalSessionId) => sessions.status(goalSessionId),
    operatorInputs: (goalSessionId) =>
      Effect.sync(() => operatorInputCounts.get(goalSessionId) ?? 0),
    // The surface's intentional close. The goal surface records no ending of its own (the
    // goal's status is its authority), so the reason reaches nothing yet.
    close: (goalSessionId) => sessions.close(goalSessionId, "operator"),
    closeGoal: (goalId) =>
      Effect.forEach(
        heldForGoal(goalId),
        (held) => sessions.close(held.id, "operator"),
        { discard: true },
      ),
    live: (goalSessionId) => {
      const held = sessions.get(goalSessionId);
      return held === undefined
        ? undefined
        : {
            sessionId: held.sessionId,
            model: held.model,
            goalId: held.meta.goalId,
          };
    },
    liveForGoal: (goalId) =>
      heldForGoal(goalId).map((held) => ({
        goalSessionId: held.id,
        sessionId: held.sessionId,
        model: held.model,
      })),
  });
});
