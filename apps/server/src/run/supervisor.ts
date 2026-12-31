/**
 * A run outlives the request that starts it.
 *
 * The first worker demo (a spike, since removed) did the whole thing in one effect: seed, create,
 * mint, register, prompt, wait, reconcile, settle, revoke. That is the right shape for a
 * demo, where the program *is* the run. It is the wrong shape for a server, where the
 * thing that asked for the run is an HTTP request that must answer in milliseconds while
 * the run takes minutes or hours. This module splits that sequence in two and gives the
 * second half an owner.
 *
 * ## What owns what
 *
 * **The attempt row is the durable record. The fiber is the ephemeral one.** Everything
 * below follows from that sentence, so it is worth being precise about it.
 *
 * - {@link startRun} does the start half and returns an attempt id. By the time it
 *   returns, the attempt row exists, a credential is minted against its fence, our MCP
 *   endpoint is registered with the harness carrying that credential, and the prompt has
 *   been accepted. Nothing after that point is the request's business.
 * - A **supervisor fiber** owns the rest: drain the session's log, publish it, reconcile,
 *   settle, revoke. It is forked into the *process* scope through a {@link FiberMap}
 *   keyed by attempt id — not into the request's scope, which closes as soon as the
 *   response is written and would take the run with it. The `FiberMap.runtime` handle is
 *   captured where this service is built, so the context those fibers run in is the
 *   layer's and demonstrably not a request's.
 * - Keying by attempt id makes **"what is running right now" a query** rather than a
 *   guess ({@link RunSupervisor.running}), and gives stop a handle to interrupt.
 * - The credential, the borrowed target store and the narration all live in the *fiber's*
 *   scope. `McpCredentials.issue` is an `acquireRelease`, so the grant is revoked when
 *   that scope closes — on success, on failure, on interruption, and on process shutdown.
 *   A credential outliving the fiber that was driving its session is the one state worth
 *   designing against.
 *
 * ## The three ways a run ends
 *
 * **It finishes.** The harness writes `session.execution.succeeded`, `.failed` or
 * `.interrupted` into the session's own log; we read it, and settle to it. That is the
 * harness stating an outcome, not us inferring one from silence.
 *
 * **Stop.** {@link RunSupervisor.stop} interrupts the fiber. The fiber's finalizer asks
 * the harness to interrupt the session, settles the attempt `interrupted` and revokes
 * every grant bound to it. `interrupted` is the one status we have first-hand knowledge
 * of: we are the ones who interrupted it. Telling the harness is not in the brief for this
 * slice and is here anyway, deliberately — "stop" on a tool that points agents at other
 * people's systems has to mean the agent stops touching them, not merely that we stop
 * watching. An attempt left `running` with a live credential after a stop would be worse
 * than one never started.
 *
 * **The process shuts down cleanly.** A `SIGINT` closes the layer's scope, which runs the
 * fiber map's own finalizer, which interrupts every entry — the fibers are forked as
 * daemons so they are not *children* of whoever started them, but the map holds them and
 * is what owns their lifetime. Each interruption then runs that supervisor's finalizer,
 * so every run in flight is settled and its authority revoked before the process exits.
 * That is the difference between a restart finding settled attempts and finding a pile of
 * `running` rows for recovery to guess at, and it is covered by a test rather than
 * assumed.
 *
 * Settling during shutdown means asking the harness over HTTP at the moment the harness
 * child is also being torn down, so those asks are bounded by
 * {@link SETTLEMENT_ASK_TIMEOUT}. A harness that cannot answer in time does not delay the
 * settlement, and a run nobody interrupted would settle `uncertain` — the honest answer,
 * and one a later sweep can still refine. Shutdown stays a matter of seconds.
 *
 * **The process dies.** The fiber is gone with it and the attempt row is left `running`.
 * This is not a gap: it is exactly the state `recovery/reconcile.ts` already sweeps at
 * startup, and it reconciles it against the harness to `uncertain` — never to `failed`.
 * Nothing here invents crash recovery; what it does is make sure the thing that crashes
 * leaves behind what recovery already reads. The one window that used to exist before the
 * row was written is closed by pre-assigning the session id; see {@link startRun}.
 *
 * ## A stream ending is not an outcome (DECISIONS.md §15)
 *
 * The drain replaces `waitForIdle`'s single long poll with a subscription to the session's
 * log, and the rule that governed the poll governs the stream identically. "The stream
 * died" and "the session finished" are different signals and both are handled:
 * {@link SupervisionEnd} names the four ways the loop can stop, and
 * {@link settlementFor} is the table that turns one of them plus the harness's own answer
 * into a status. A stream that ends or fails with no terminal entry reconciles against
 * `sessionStatus` and records `uncertain` when that cannot answer either. **The prompt is
 * never resubmitted**, on any path.
 *
 * Those two — and the bound on asking the harness during settlement — now live in
 * `run/settlement.ts`, because `plan/planSupervisor.ts` settles a planner round from the
 * same signals and the one thing this application will not keep two copies of is the rule
 * that turns silence into `uncertain`. Nothing about them changed in the move.
 */
import {
  RunRefused,
  WORKER_MCP_SERVER,
  defaultPillInstance,
  deriveIntentOutcome,
  type IntentOutcomeStatus,
  type ModelOptionSelection,
  type Observation,
  type ObservationOutcome,
  type RunStarted,
  type RunningAttempt,
  type RunStopped,
  constraintChangeLines,
  constraintLines,
  factChangeLines,
  factLines,
  type GivenFact,
  shownToolName,
  CHAIN_REFUSED_KIND,
  FALLBACK_RUNS_KIND,
  FALLBACK_SKIPPED_KIND,
  fallbackTurn,
  isRefused,
  modelFamilyOf,
  type AttemptCheck,
  type FallbackTurn,
  type IntentWorker,
} from "@bit/contracts";
import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Redacted,
  Semaphore,
  Stream,
  Duration,
} from "effect";

import {
  AgentHarness,
  lastAssistantText,
  oneLine,
  toolInputLine,
  type HarnessNarration,
  type MessageEntry,
  type SessionRef,
  type TerminalOutcome,
} from "../harness/agentHarness";
import { isHarnessSide, logRefusedOpen } from "../harness/harnessFailure";
import { derivedMessageId } from "../harness/messageId";
import {
  compactionOf,
  compactionStep,
  handOffDue,
  COMPACTION_SLOT,
  COMPACTION_STEER_URGENCY,
  type NarratedCompaction,
} from "./compactions";
import { WindDownWindow, windowMinutes } from "./windDownWindow";
import {
  choiceOf,
  resolveSessionModelOptions,
  resolveThinkingOptions,
} from "../harness/modelOptions";
import {
  askHarnessModels,
  HarnessResolver,
  type HarnessNotReady,
  type ResolvedHarness,
} from "../harness/resolver";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { McpCredentials } from "../mcp/credentials";
import { PlacementGuide } from "../mcp/placementGuide";
import * as identifier from "../persistence/identifier";
import {
  definitionOfWorker,
  workerAsStarted,
  operatorScope,
  parkedClaimWords,
  type AttemptConstraintsInput,
  type AttemptRow,
  type AttemptTerminalStatus,
  type ClaimMode,
  type ClaimResult,
  type ObservationStore,
  type OperatorPick,
  type StoredIntent,
  type StoredIntentSuggestion,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import type { HandoffRecord } from "../persistence/workerChainStore";
import { WAKE_WAITING_KIND, isParkedNow } from "../persistence/parked";
import { sentBackCounts } from "../persistence/reportStore";
import { verdictAnswerOf } from "./reportReviewApi";
import { LEAVE_KINDS } from "../persistence/goalLoopStore";
import { TRIAGE_HOLD_KIND } from "../persistence/triageStore";
import {
  callLines,
  windDownCutOff,
  windDownEndOfRow,
  type AttemptWindDownWhy,
  type WindDownEnd,
} from "../persistence/windDownStore";
import {
  sessionPermissions,
  attemptSteerMessage,
  attemptStopMessage,
  constraintNoticeBubble,
  constraintsChangedMessage,
  factNoticeBubble,
  workerFactsChangedMessage,
  endAttemptReminderMessage,
  GOAL_CHAT_SENDER,
  goalAgentWorkerMessage,
  operatorWorkerMessage,
  PLANNER_SENDER,
  senderLine,
  handoffBriefText,
  permissionNoticeBubble,
  permissionSetLines,
  reachedThroughPart,
  workerPermissionsChangedMessage,
  resumeAfterPauseBriefText,
  resumedSessionMessage,
  reportVerdictBlock,
  type ReportVerdictTold,
  VERDICT_TOLD_AGAIN_BECAUSE,
  withIntentKind,
  afterCompactionMessage,
  CONTESTED_NOW_HEADING,
  type IntentKindBrief,
  summaryRequestMessage,
  windDownRequestMessage,
  roleSystemPrompt,
  taskReadyMessage,
  workerBriefText,
  fallbackWorkerSection,
  type HandoffAttemptOutcome,
  type ResumedSessionStory,
} from "@bit/prompts";
import { sessionReopen } from "../harness/sessionReopen";
import { attemptPart, sessionMarks } from "./sessionSlices";
import { agentNamed, briefText } from "../agent/promptTexts";
import { SessionTasks } from "../agent/sessionTasks";
import { workerTask } from "../agent/taskContent";
import { findingContextLines } from "../briefing/contexts";
import { readScopeBlock } from "../briefing/scopeBlock";
import { sessionSkills } from "../skills/sessionSkills";
import { optionalBitSkills } from "../skills/skillStore";
import { BIT_WORKER_SKILLS } from "../skills/catalogue";
import {
  BIT_ENDED_TURN_TEXT,
  SERVER_STOPPED_TURN_TEXT,
  WIND_DOWN_FORCE_STOPPED_TEXT,
} from "./attemptNarration";
import {
  NARRATED_END_WAIT,
  narratesOnSharedBus,
  RunNarrations,
} from "./narration";
import { WorkerActivity, makeWorkerActivity } from "./workerActivity";
import { AttemptMessageRefused } from "@bit/contracts";
import type { ConstraintChange } from "../persistence/constraintStore";
import type { FactChange } from "../persistence/factStore";
import type { PermissionChange } from "../persistence/permissionStore";
import {
  AttemptEnds,
  AttemptSettlements,
  AttemptSteerRefused,
  AttemptStopRefused,
  LoopSignals,
  TriageCuts,
  announce,
  type AttemptSteerInput,
  type AttemptSteered,
  type AttemptStopInput,
  type AttemptStopped,
  type GoalWorkerMessageInput,
} from "./steering";

export {
  AttemptSteerRefused,
  type AttemptSteerInput,
  type AttemptSteered,
} from "./steering";
import {
  attemptEndOf,
  effectiveChain,
  endedWorkers,
  handoffOutcomeOf,
  refusalLine,
  refusedWorkerOf,
  workersBefore,
  lastRequestsOf,
  isDismissedResult,
  lateDismissalLine,
  contestedLines,
  positiveVerdictVoided,
  stoppedCounting,
  unendedOutcomes,
} from "./workerChain";
import {
  WorkerChecks,
  ranFamily,
  seenWorkerRefusal,
  wasCutShort,
} from "./workerCheckApi";
import { inBrackets } from "./sentences";
import {
  SETTLEMENT_ASK_TIMEOUT,
  renderEnd,
  settlementFor,
  type SupervisionEnd,
} from "./settlement";

/**
 * Where a worker calls back into, as something that can be asked later.
 *
 * **This exists to break a real cycle, and the cycle is worth stating.** The browser API's
 * handler group needs {@link RunSupervisor}. The supervisor needs two URLs from the
 * control plane: the MCP endpoints, for the registration body it hands the harness. They
 * belong to `ControlPlaneEndpoint`, which is the listener — and the listener is built
 * *with* the browser API's routes merged onto its router. Three layers, each needing the
 * next.
 *
 * Both URLs together in one service rather than two, because they are answerable at the
 * same instant and by the same thing: splitting them would be two gates to publish and
 * two chances to publish only one.
 *
 * The knot is only tied because of *when* the URL is needed, not whether: the supervisor
 * wants it when a run starts, which is always after the listener is up. So the service's
 * value is an `Effect<string>` rather than a `string`, and the cycle becomes an ordering
 * that a composition root states in one place.
 *
 * Two ways to provide it, for the two kinds of caller:
 *
 * - {@link fromEndpoint} for anything whose listener is already a built layer — a test, a
 *   spike demo — where there is no cycle to break and the direct dependency is clearer.
 * - {@link pending} for a composition root that is inside the cycle. It hands back a layer
 *   and the function that answers it, and the root publishes the URL as soon as the
 *   listener exists. A `start` that somehow arrived first would *wait* for it rather than
 *   fail, which is the right answer: the URL is moments away and refusing would be
 *   inventing a failure out of a startup ordering.
 */
export interface WorkerUrls {
  /** Where the worker's MCP client connects, carrying its attempt credential. */
  readonly mcp: string;
  /**
   * Where a **planner round**'s MCP client connects, carrying its round credential.
   *
   * A second URL because the two roles are offered different tool lists and each endpoint
   * refuses the other's credential (`mcp/server.ts`'s header). It is here rather than in a
   * service of the plan supervisor's own for the reason both URLs are together in the
   * first place: all three are answerable at the same instant by the same listener, and a
   * second gate to publish is a second chance to publish only one.
   *
   * The name on this interface is now slightly wrong — a planner is not a worker — and it
   * is left alone deliberately: renaming `WorkerEndpoints` would touch every call site and
   * every test for a word, while the comment that says what it holds costs nothing.
   */
  readonly plannerMcp: string;
  /** Where a round's fallback main agent's MCP client connects (round fallback1). */
  readonly fallbackMcp: string;
  /** Where the main agent evaluator's MCP client connects (round fallback1). */
  readonly evaluatorMcp: string;
  /** Where the worker evaluator's MCP client connects (round workerfb1). */
  readonly workerEvaluatorMcp: string;
  /** Where a challenger stage's MCP client connects (goal-loop slice 4a). */
  readonly challengerMcp: string;
  /** Where a round's butler stage's MCP client connects (surface tree ST3b-1). */
  readonly butlerMcp: string;
  /** Where a triager's MCP client connects (findings loop F4). */
  readonly triagerMcp: string;
  /** Where a report reviewer's MCP client connects (findings loop F6b-1). */
  readonly reviewerMcp: string;
  /**
   * Where a **goal agent**'s MCP client connects, carrying its goal credential.
   *
   * A third URL, for {@link plannerMcp}'s reason. `plan/goalConversation.ts` is what
   * registers against it; nothing in this file uses it, and it is here because all three
   * are answerable at the same instant by the same listener and a second gate to publish
   * is a second chance to publish only one.
   */
  readonly goalMcp: string;
  /**
   * Where the **scope importer**'s MCP client connects, carrying its importer credential.
   *
   * A fourth URL, for {@link plannerMcp}'s reason. `import/scopeImporter.ts` is what
   * registers against it; nothing in this file uses it, and it is here because all four
   * are answerable at the same instant by the same listener.
   */
  readonly importerMcp: string;
}

export class WorkerEndpoints extends Context.Service<
  WorkerEndpoints,
  {
    /** Where the worker calls back into. Resolved once the listener is up. */
    readonly urls: Effect.Effect<WorkerUrls>;
  }
>()("bit/run/WorkerEndpoints") {
  /** The URLs of a listener that is already in context. */
  static readonly fromEndpoint: Layer.Layer<
    WorkerEndpoints,
    never,
    ControlPlaneEndpoint
  > = Layer.effect(
    WorkerEndpoints,
    Effect.map(ControlPlaneEndpoint, (endpoint) =>
      WorkerEndpoints.of({
        urls: Effect.succeed({
          mcp: endpoint.mcpUrl,
          plannerMcp: endpoint.plannerMcpUrl,
          fallbackMcp: endpoint.fallbackMcpUrl,
          evaluatorMcp: endpoint.evaluatorMcpUrl,
          workerEvaluatorMcp: endpoint.workerEvaluatorMcpUrl,
          challengerMcp: endpoint.challengerMcpUrl,
          butlerMcp: endpoint.butlerMcpUrl,
          triagerMcp: endpoint.triagerMcpUrl,
          reviewerMcp: endpoint.reviewerMcpUrl,
          goalMcp: endpoint.goalMcpUrl,
          importerMcp: endpoint.importerMcpUrl,
        }),
      }),
    ),
  );

  /**
   * A URL that is not known yet, plus the way to answer it.
   *
   * The returned `publish` is called once, by the composition root, as soon as the
   * listener is built. Calling it twice is harmless and ignored — a `Deferred` keeps its
   * first answer — so a root that is restructured later cannot silently change which URL
   * workers are told about.
   */
  static readonly pending = (): {
    readonly layer: Layer.Layer<WorkerEndpoints>;
    readonly publish: (urls: WorkerUrls) => Effect.Effect<void>;
  } => {
    const gate = Deferred.makeUnsafe<WorkerUrls>();
    return {
      layer: Layer.succeed(
        WorkerEndpoints,
        WorkerEndpoints.of({ urls: Deferred.await(gate) }),
      ),
      publish: (urls) => Effect.asVoid(Deferred.succeed(gate, urls)),
    };
  };
}

/**
 * What starting one run needs. The attempt and worker ids are minted here; the goal and
 * the intent are not minted at all, because a run claims an intent that already exists.
 */
export interface RunInput {
  /** Whose evidence this run writes to. Dispatch is by this id, everywhere. */
  readonly targetId: string;
  /**
   * The intent to run. It is **claimed**, not created: the run refuses (`RunRefused`,
   * naming why) unless the intent exists in this target, is `open`, and sits under an
   * `active` goal. The prompt is the intent's `question` and the goal is the intent's own,
   * which is why neither is a field here — a second source for either would be two
   * answers to "what is this run about".
   */
  readonly intentId: string;
  /**
   * The target's folder: the engagement's own, which the operator picked when the target
   * was registered, or the server's workspace root for a target without one.
   *
   * **Each attempt works in a folder of its own inside it** (goal port W1):
   * `<workspace>/attempts/<attempt-id>/`, made when the attempt starts, recorded on its row,
   * and never deleted by bit. The session's cwd is that folder; the target's folder stays
   * readable and writable to it as the shared place. Per session rather than per harness
   * instance, which is what lets one instance drive two targets in two folders.
   */
  readonly workspace: string;
  /**
   * Whether {@link workspace} is the target's own folder (the default). `false` for a target
   * registered without one, whose attempts run in the server's workspace root itself, as
   * before W1: bit makes no folders in a root it was not given for this target.
   */
  readonly targetFolder?: boolean | undefined;
  /**
   * Which configured harness to run on: the operator's explicit pick, else the intent's
   * *suggestion*, else the server's default.
   *
   * Slice B said this would arrive "as a resolver in front of {@link AgentHarness}, not as
   * a field here", and both halves of that happened: the field is an *id*, and what turns
   * it into a harness is {@link HarnessResolver}, before anything below this is forked. The
   * supervisor never sees a set of harnesses and cannot ask which driver it got.
   *
   * **Pinned the moment the run starts and never re-pointed.** The attempt row stores it
   * (migration `0014`) and nothing updates it: moving work to another harness is a
   * replacement attempt, not a retarget (DECISIONS.md §15). An id this server does not
   * configure, or one whose harness did not come up, is refused `harness_not_ready` before
   * a row is written. **That refusal is for an explicit pick only.** A suggestion the
   * intent carries that cannot be honoured falls back to the default and the result says
   * so (`RunStarted.instanceFallback`); see {@link chooseHarness}.
   */
  readonly instanceId?: string | undefined;
  /**
   * Which model, inside the chosen harness instance.
   *
   * A harness-scoped name (`openai/gpt-5.6-sol`, `claude-sonnet-5`) and optional: a caller
   * that names none gets that instance's configured default. Not validated against the
   * instance's catalogue here — the catalogue is what the picker *offers*, and whether a
   * model can actually run is the harness's answer to give rather than ours to guess at.
   */
  readonly model?: string | undefined;
  /**
   * What the caller chose *of* that model: reasoning depth, and whatever else it offers.
   *
   * Resolved here rather than trusted: the browser's catalogue can be older than this
   * process's, so a selection naming an option the model does not offer is **dropped**
   * and a value outside a descriptor's choices **falls back** to that descriptor's
   * default (`@bit/contracts`'s `modelOption.ts`, which is the same code the picker
   * normalises with). A stale client is the expected case here and not a client error —
   * refusing the run over it would make a harness restart look like a bug in the browser.
   *
   * Dropped ids are logged, because a selection that silently stops having an effect is
   * exactly the kind of quiet loss this product keeps refusing to ship.
   */
  readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
  /** Shown as the session's title in the harness's own UI. */
  readonly title: string;
  /**
   * The goal loop started it by itself (goal-loop slice 6c, automatic dispatch): recorded on
   * the attempt — "Started automatically" — and otherwise exactly Run this intent.
   */
  readonly startedAutomatically?: boolean | undefined;
}

/**
 * The harness, model and options a run gets, and what became of a suggestion.
 *
 * `fallback` is non-null only when the intent *suggested* an instance this server could
 * not give it. It is the visible half of the spec's decision 13: a dead suggestion falls
 * back **and says so**.
 */
export interface HarnessChoice {
  readonly resolved: ResolvedHarness;
  readonly model: string | undefined;
  readonly modelOptions: readonly ModelOptionSelection[] | undefined;
  readonly fallback: {
    readonly requested: string;
    readonly reason: string;
  } | null;
}

/**
 * Decides which harness, model and options a run gets. Written once, here, and tested on
 * its own.
 *
 * ## The order
 *
 * **Instance:** the operator's explicit `instanceId`, then the intent's suggestion, then
 * the server's default.
 *
 * - An **explicit** id that does not resolve is **refused** (`HarnessNotReady`, which the
 *   supervisor reports as `harness_not_ready`). The operator asked for that harness by
 *   name; running somewhere else would make the attempt's recorded instance something they
 *   did not pick.
 * - A **suggestion** that does not resolve **falls back to the default and says so**
 *   ({@link HarnessChoice.fallback}). A suggestion is the planner's or an earlier operator's
 *   guess about what would suit the intent; it is not a promise anybody made to this
 *   operator, and refusing a run over a harness that has since gone away would turn
 *   advice into a veto. If the *default* cannot resolve either, that refusal stands, since
 *   there is nowhere to run.
 *
 * **Model:** the operator's explicit `model`, then the suggestion's, then the instance's
 * default (which is `undefined` here; the instance fills it in). The suggestion's model and
 * options are used **only on the instance they were suggested for**. A model name is
 * harness-scoped, so a suggestion made for one harness applied to another would be a name
 * that means nothing there, or worse, something different. So they are ignored when the
 * suggested instance fell back or the operator chose another one. A suggestion that named
 * a model but no instance applies to the default instance, which is where it lands.
 *
 * **Options:** the operator's explicit list, else the suggestion's when it applies **and**
 * the model is the one it was suggested with (options are per model), else none.
 *
 * Nothing here is written down as provenance. The attempt row records what actually ran.
 */
export const chooseHarness = (
  resolver: HarnessResolver["Service"],
  explicit: {
    readonly instanceId?: string | undefined;
    readonly model?: string | undefined;
    readonly modelOptions?: readonly ModelOptionSelection[] | undefined;
  },
  suggestion: StoredIntentSuggestion,
): Effect.Effect<HarnessChoice, HarnessNotReady> =>
  Effect.gen(function* () {
    const pick =
      explicit.instanceId === undefined || explicit.instanceId === ""
        ? undefined
        : explicit.instanceId;

    let resolved: ResolvedHarness;
    let fallback: HarnessChoice["fallback"] = null;
    if (pick !== undefined) {
      resolved = yield* resolver.resolve(pick);
    } else if (suggestion.instanceId !== null) {
      const tried = yield* Effect.result(
        resolver.resolve(suggestion.instanceId),
      );
      if (tried._tag === "Success") {
        resolved = tried.success;
      } else {
        fallback = {
          requested: suggestion.instanceId,
          reason: tried.failure.message,
        };
        resolved = yield* resolver.resolve(undefined);
      }
    } else {
      resolved = yield* resolver.resolve(undefined);
    }

    const suggestionApplies =
      fallback === null &&
      (suggestion.instanceId === null
        ? pick === undefined
        : resolved.instance.instanceId === suggestion.instanceId);
    const model =
      explicit.model ??
      (suggestionApplies ? (suggestion.model ?? undefined) : undefined);
    const modelOptions =
      explicit.modelOptions ??
      (suggestionApplies &&
      (explicit.model === undefined || explicit.model === suggestion.model)
        ? (suggestion.modelOptions ?? undefined)
        : undefined);
    return { resolved, model, modelOptions, fallback };
  });

/**
 * A run after its intent was claimed and its harness chosen: the {@link RunInput} with
 * what only the claim could supply, and the choice made.
 *
 * Internal, and the only place the prompt exists. It is the intent's `question`, taken from
 * the claim and not from the caller, so a run is exactly the intent that was claimed.
 */
/**
 * What a worker's brief told it of its intent that does not change while it runs (findings
 * loop PC): the question as stored, what its kind's section is built from, and the skills
 * chosen for it. Kept on the running attempt so the message after a compaction says them
 * again in the same words; what can change — the contested observations, a dismissal made
 * after the fact, a wind-down — is read when the compaction happens.
 */
interface SessionStateBase {
  readonly question: string;
  readonly kind: IntentKindBrief;
  readonly skills: readonly string[];
}

interface Dispatch extends RunInput {
  /**
   * The attempt this one carries on from, when it is a continuation (S7).
   *
   * Present means the attempt row is written by `openReplacementAttempt` rather than by
   * `seedAttempt`: a new id, a new fence, no inherited harness session, and
   * `replaces_attempt_id` naming the interrupted one. It is the field that keeps
   * `agentHarness.ts`'s rule intact rather than breaking it — carrying work on after an
   * interruption means a new attempt identity, so a settlement record never has to lie
   * about what one attempt did.
   */
  readonly replaces?: string | undefined;
  /** What the operator picked by hand on Run (bug-forge B fix 1); recorded on its start. */
  readonly operatorPick?: OperatorPick | undefined;
  /**
   * The attempt's own folder, `<workspace>/attempts/<attempt-id>/` (goal port W1): its
   * session's cwd. Absent for a target without a folder of its own: it runs in `workspace`.
   */
  readonly folder?: string | undefined;
  /** The goal's objective. Advisory prose; never enforcement (§4). */
  readonly goal: string;
  /** The intent's question. */
  readonly question: string;
  /**
   * The prompt text. Never contains a credential.
   *
   * The question verbatim, or the authorized-scope block followed by the question when
   * this target has a scope. A worker gets no preamble and no briefing, so this field is
   * the whole of what it is told.
   */
  readonly task: string;
  /**
   * What `bit_read_task` hands the worker as its briefing (goal port slice F): the Worker
   * attempt brief or the Next-worker handoff. `task` is then only the trigger pointing at it.
   */
  readonly briefing?: string | undefined;
  /** Appended to the harness's system prompt: persona, role protocol, task pointer (slice F). */
  readonly systemPrompt?: string | undefined;
  /** The facts revision `systemPrompt` was rendered from, stamped on the attempt (F2). */
  readonly factsRevision?: number | undefined;
  /**
   * The facts `systemPrompt` holds, reached from its intent's nodes (surface tree ST4): what
   * the start compares with what reaches the intent once its opening is in, as
   * {@link constraintsSent}. Absent: its prompt has no facts block.
   */
  readonly factsSent?:
    | { readonly revision: number; readonly facts: readonly GivenFact[] }
    | undefined;
  /**
   * The constraints `systemPrompt` holds and the revision the attempt starts at, stamped on
   * the attempt (surface tree ST3b-2): what a later change is compared against.
   */
  readonly constraints?: AttemptConstraintsInput | undefined;
  /**
   * What its session holds of its constraints once its opening is in (ST3c, L1): the list
   * that reached its intent when the dispatch read it — its system prompt's, or, for a
   * reopened session, the old prompt's plus what its first message says changed. A change
   * that lands before the harness takes the opening finds no running session to tell, so
   * the start compares this against what reaches the intent then and tells the difference.
   */
  readonly constraintsSent?: AttemptConstraintsInput | undefined;
  /**
   * What its task's scope block says of a service or files reached through a host, and the
   * newest option that was set when it was read (round contexts4): what the start, a notice
   * and a compaction's message compare with what holds then. Absent: it has no scope read.
   */
  readonly permissionsSent?: PermissionsSent | undefined;
  /** What its brief says of its intent, kept to say again after a compaction (PC). */
  readonly stateBase?: SessionStateBase | undefined;
  readonly fallback: HarnessChoice["fallback"];
  /** Its place in the intent's worker chain (goal-loop slice 5a). */
  readonly chain: {
    readonly run: number;
    readonly index: number;
    readonly worker: string;
    readonly resumedFrom: string | null;
  };
  /**
   * The worker definition it runs as — the one whose opening `task` begins with — recorded
   * on its row and its `attempt.started` (goal-loop slice 5b, fix 1, M1).
   */
  readonly definitionId: string;
  /**
   * Resume reopens a paused attempt's own harness session (bug-forge C4): the session id to
   * open with `resume`, and the attempt that held it. `folder` is then that attempt's.
   */
  readonly reopen?:
    { readonly fromAttemptId: string; readonly sessionId: string } | undefined;
  /** Why a reopen Resume tried fell back to a fresh session (bug-forge C4), for its card. */
  readonly reopenRefused?: string | undefined;
  /**
   * The reports whose verdicts `task` carries (findings loop F6c): marked delivered once the
   * harness has taken that message — not before, so a start that never prompts leaves them
   * owed.
   */
  readonly verdictsTold?: readonly string[] | undefined;
  /**
   * The worker skills chosen for its intent, by name (findings loop F3): what its session is
   * handed beside bit's own, at its start and at a reopen alike.
   */
  readonly workerSkills: readonly string[];
}

/**
 * How many settled runs are kept for a stop response to report.
 *
 * A courtesy, not a record. The durable answer is the attempt row and its
 * `attempt.settled` event, and anything that needs the history reads those.
 */
const SETTLEMENT_MEMORY = 64;

/**
 * What one running attempt's supervisor is holding.
 *
 * The contract's own shape, extended rather than restated: what this process answers about
 * a run it is supervising is exactly {@link RunningAttempt}, and a second declaration of
 * those fields would be a place for the two to drift.
 *
 * The one addition is `workspace`, which is **not** on the contract: the target's folder,
 * kept for the run's own chain step. {@link RunSupervisor.running} projects it back off.
 */
interface Supervised extends RunningAttempt {
  readonly workspace: string;
  readonly title: string;
  readonly goalId: string;
  /** The harness this attempt runs on, for a steer into its session. */
  readonly harness: AgentHarness["Service"];
  /**
   * Serialises a steer against the end of the run (goal-loop slice 5a): a steer is
   * delivered only while the run is still waiting on its session, and the run does not
   * settle while one is being delivered.
   */
  readonly lock: Semaphore.Semaphore;
  /** Set under {@link lock} once the run stops waiting: a steer after it is refused. */
  ending: boolean;
  /** Set under {@link lock} when a steer was delivered: the run waits for its turn too. */
  steered: boolean;
  /**
   * Set by Stop worker… once the turn is over and its handoff summary is being taken (fix 1,
   * H1): the interrupted handoff records the summary as missing ("stopped by the operator")
   * and the chain pauses, rather than leaving the chain to the next start's sweep.
   */
  handoffStopped: boolean;
  /**
   * Its chain step waits for what is found of its run (round workerfb1), which takes minutes:
   * a stop is taken by that wait ({@link stopRequested}), whoever ended the attempt.
   */
  beingRead: boolean;
  /**
   * Stop worker… was asked for, at any point (fix 2, L-2). The chain step reads it before it
   * asks for a summary, while it waits for one, and before it starts the next worker: a stop
   * that lands just after a turn ends, when the step runs to its end, must still pause it.
   */
  stopRequested: boolean;
  /**
   * A planner round's `stop_attempt` took this attempt (slice 6c, goal port B1): set under
   * {@link lock} before its message is delivered, so a second stop is refused and the
   * chain — which reads {@link stopRequested}, the operator's — moves on rather than pauses.
   */
  plannerStopping: boolean;
  /** Whether its opening prompt was accepted: before that a wind-down stops it instead. */
  started: boolean;
  /**
   * Its goal's wind-down asked it to wrap up (slice 6d), set under {@link lock} once the
   * request is in: it settles `interrupted` and its chain does not advance.
   */
  windingDown:
    { readonly why: AttemptWindDownWhy; readonly at: number } | undefined;
  /** The window ran out and it is being stopped by force (slice 6d). */
  forceStopping: boolean;
  /** Its tool calls without a result yet, by call id: what a force-stop leaves uncertain. */
  readonly openCalls: Map<string, string>;
  /**
   * When bit saw its worker's `end_attempt` — first by the write's announcement (bug-forge C3
   * fix 2), else by its result in the narration or by the row on a later tool call (fix 1,
   * M1) — set under {@link lock}: from then on it takes no message, steer, stop message or
   * wind-down request, and its turn is ended after {@link WORKER_END_GRACE} — or at its
   * next tool call, whichever comes first.
   */
  workerEnded: number | undefined;
  /**
   * The row's `end_at` once {@link workerEnded} is set (fix 2): a tool call the harness
   * reported after it ends the turn at once; one reported before it was not after the end.
   */
  endAt: number | undefined;
  /** When bit asked the harness to end that turn (M1): asked once. */
  endCutAt: number | undefined;
  /**
   * Set when the run's own finalizer begins (bug-forge C4, C3 review 3 L1): the run is over,
   * whatever ended it. A grace or a backstop forked into the service scope that wakes after
   * this asks nothing of the harness — its session may be closed, or, once Resume reopens it
   * under the same id for a new attempt, someone else's.
   */
  runOver: boolean;
  /** What its brief says of its intent, to say again after a compaction (PC). */
  readonly stateBase: SessionStateBase | undefined;
  /**
   * The post-compaction messages that carried the hand-off request and that its harness has
   * not reported taken, by message id, each with its compaction's id (PC fix 1, n1).
   */
  readonly handOffRequests: Map<string, string>;
  /**
   * Its session took a hand-off request (n1), as the narration reported it: from its next
   * compaction on it is wound down instead of asked again. In memory only — it is this
   * run's, and a run does not outlive its process; the views read the same fact from the
   * compaction rows (`handOffAskedAt`).
   */
  handOffAsked: boolean;
  /**
   * The target's constraint revision its session was brought up to when it started (ST3c,
   * L1), set under {@link lock}: a notice of a change at or below it is already in.
   */
  constraintsTold: number | undefined;
  /** The same for the target's facts revision (surface tree ST4). */
  factsTold: number | undefined;
  /** The same for what agents may do with a reached service (round contexts4). */
  permissionsTold: number | undefined;
  /** What its task says of that ({@link Dispatch.permissionsSent}). */
  readonly permissionsSent: PermissionsSent | undefined;
}

/** The rules a worker's task was written with, and the option revision they were read at. */
interface PermissionsSent {
  readonly rules: string;
  readonly revision: number;
}

/**
 * How long a worker that ended its attempt with `end_attempt` keeps its turn (bug-forge C3
 * fix 1, M1): long enough for its closing words to land, then bit ends the turn — at once if
 * it starts another tool call first. The tool's result already told it to start nothing more;
 * live, a cooperative worker stops within 2–4 s of the call by itself.
 */
export const WORKER_END_GRACE: Duration.Input = "3 seconds";

/**
 * An operator message delivered into a running attempt, held **in memory** until its
 * harness's transcript holds it (bug-forge C3 fix 2, L1). Its words are the operator's: never
 * stored, never logged.
 */
export interface UntakenOperatorMessage {
  readonly messageId: string;
  readonly text: string;
  readonly acceptedAt: number;
}

/**
 * How long a message the harness reported taken is still held for a replay whose transcript
 * does not name it (fix 2, L1): the moment between the take and the harness writing it, and a
 * bound on a transcript entry that never carries its id.
 */
const TAKEN_HOLD_MS = 10_000;

/**
 * What continuing one interrupted attempt needs (S7.3).
 *
 * Deliberately **not** `RunInput` with two extra fields: an intent id is absent, because a
 * continuation runs the slice the dead attempt was running and taking a second source for
 * that would let a caller point a continuation at a different intent. Everything else is
 * the same per-target layout a start needs.
 */
export interface ContinueAttemptInput {
  readonly targetId: string;
  /** The interrupted attempt. Its intent, and only its intent, is what this carries on. */
  readonly replacesAttemptId: string;
  /** See {@link RunInput.workspace}. */
  readonly workspace: string;
  /** See {@link RunInput.targetFolder}. */
  readonly targetFolder?: boolean | undefined;
  /** See {@link RunInput.title}. */
  readonly title: string;
  /**
   * What the new worker is told about the attempt it is carrying on from, above the
   * question.
   *
   * Assembled by the caller — `recovery/continuation.ts`, from the harness's own
   * `messages()` — and **may be empty**: failing to produce a summary does not stop the
   * continuation, because a continuation with no summary is better than no continuation.
   */
  readonly note: string;
}

/** Where a target's workers run, and the title their sessions carry. */
export interface Placement {
  readonly workspace: string;
  readonly title: string;
  /** See {@link RunInput.targetFolder}. */
  readonly targetFolder?: boolean | undefined;
}

/** What a wake of a parked worker came to (findings loop F6c, `RunSupervisor.wake`). */
export type WakeOutcome =
  "woken" | "released" | "no_place" | "waiting" | "not_due";

/** One verdict a worker's opening carries, worded, and the session that submitted it. */
type OwedVerdict = ReportVerdictTold & {
  readonly sessionAttemptId: string;
  /**
   * bit delivered it before (F6c fix 1, L1): it is not owed, and it is told again because
   * it is still the intent's last word — the worker that took it may not have acted on it.
   */
  readonly again: boolean;
};

/**
 * What the claim of a finding intent reached behind an in-scope endpoint, a line each (round
 * contexts3): from the intents it builds on and its own attempts. Empty for any other kind,
 * and when it cannot be read: a brief is not held back for it.
 */
const reachedByFinding = (
  store: ObservationStore["Service"],
  targetId: string,
  goalId: string,
  intentId: string,
): Effect.Effect<readonly string[]> =>
  Effect.orElseSucceed(
    Effect.gen(function* () {
      const intent = yield* store.intent(intentId);
      return intent?.kind === "finding"
        ? yield* findingContextLines(store, targetId, goalId, [
            ...intent.linkedIntentIds,
            intentId,
          ])
        : [];
    }),
    () => [],
  );

/**
 * The verdicts a worker's opening on an intent carries (findings loop F6c), worded as
 * `await_report_verdict` words them — the same count and the same next step, whichever way
 * a verdict reaches a worker:
 *
 * - every verdict bit still **owes** the intent's worker, oldest first;
 * - then the intent's **standing** verdict (F6c fix 1, L1, `standingVerdictOfIntent`): its
 *   newest report, returned or dismissed, whatever was delivered. Delivery means a harness
 *   took the message, not that a worker acted on it, so the next worker is told again. A
 *   report that is owed is in the first list and is not repeated.
 */
const verdictsOwed = (store: ObservationStore["Service"], intentId: string) =>
  Effect.gen(function* () {
    const owed = yield* store.owedWakesOfIntent(intentId);
    const standing = yield* store.standingVerdictOfIntent(intentId);
    const again =
      standing === undefined ||
      owed.some((wake) => wake.reportId === standing.reportId)
        ? undefined
        : standing;
    if (owed.length === 0 && again === undefined)
      return [] as readonly OwedVerdict[];
    const reports = yield* store.reportsOfIntent(intentId);
    const counts = sentBackCounts(reports);
    const worded = (
      reportId: string,
      verdict: OwedVerdict["verdict"],
      toldAgain: boolean,
    ): OwedVerdict[] => {
      const report = reports.find((each) => each.reportId === reportId);
      if (report === undefined) return [];
      const sentBack = counts.get(report.reportId);
      const answer = verdictAnswerOf(
        report,
        report.state === "dismissed" ? (sentBack?.ofSession ?? 0) : 0,
        sentBack?.count ?? null,
      );
      return [
        {
          reportId: report.reportId,
          verdict,
          decidedBy: report.decidedBy,
          notes: answer.notes,
          findingId: answer.findingId,
          count: answer.count,
          next: answer.next,
          sessionAttemptId: report.sessionAttemptId,
          again: toldAgain,
        },
      ];
    };
    return [
      ...owed.flatMap((wake) => worded(wake.reportId, wake.verdict, false)),
      ...(again === undefined
        ? []
        : worded(again.reportId, again.verdict, true)),
    ];
  });

/** What Resume in another worker… needs (goal-loop slice 5a). */
export interface ResumeInput extends Placement {
  readonly targetId: string;
  readonly intentId: string;
  /** The settled attempt the new one continues from: stopped, uncertain or failed. */
  readonly fromAttemptId: string;
  /** Which of the intent's chain workers runs it, 0-based. */
  readonly workerIndex: number;
  /** The goal loop resumes it by itself (slice 6d: an intent the pause held). */
  readonly startedAutomatically?: boolean | undefined;
  /**
   * The worker definition it runs as (slice 5b), when not that chain worker's own. Checked
   * by the caller: an active worker definition of the target, or the chain worker's own.
   */
  readonly definitionId?: string | undefined;
}

export class RunSupervisor extends Context.Service<
  RunSupervisor,
  {
    /**
     * Starts a run and returns as soon as the prompt is accepted.
     *
     * Does **not** wait for the run. The returned attempt id is the handle for everything
     * afterwards: `GET` it in {@link running}, `stop` it, and find its observations and
     * its two lifecycle events under it in the target's own database.
     */
    readonly start: (input: RunInput) => Effect.Effect<RunStarted, RunRefused>;
    /**
     * Carries an interrupted attempt's slice on under a **new** attempt identity (S7.3).
     *
     * The shape of a worker continuation after a restart, and the reason it is not a resume:
     * an attempt has a fence, a settlement and observations filed under its id, so a second
     * run beneath that id would make its record lie. The interrupted attempt keeps whatever
     * the sweep gave it (`uncertain`, with the harness's own sentence on its
     * `attempt_recoveries` row), this one is a fresh attempt linked by
     * `replaces_attempt_id`, and {@link ContinueAttemptInput.note} is what carries the dead
     * attempt's transcript into the new one's prompt.
     *
     * **It never ends the predecessor.** Terminalizing is the sweep's, it has already
     * happened by the time anything is dispatched, and a predecessor still `running` is a
     * refusal here rather than a row this call moves.
     *
     * The workspace is the caller's, as it is for {@link start} and for the same reason: it
     * is a fact about the target that lives in the registry, and this service does not
     * hold it. (So was the policy gate's audit path, until the gate was removed on
     * 2026-11-06: the plan's "Policy gate removed" entry.)
     */
    readonly continueAttempt: (
      input: ContinueAttemptInput,
    ) => Effect.Effect<RunStarted, RunRefused>;
    /**
     * Interrupts one run, settles its attempt and revokes its authority.
     *
     * Refuses `unknown_attempt` when nothing is running under that id in *this* process.
     * That is deliberately not the same question as "is the attempt row `running`": a row
     * left `running` by a dead process has no fiber to interrupt, and the thing that
     * settles it is the startup sweep, not this.
     */
    readonly stop: (
      attemptId: string,
      /**
       * Stop worker…'s optional reason (goal-loop slice 5a). Recorded on the attempt before
       * it is interrupted, so it reads "Stopped by you" and its chain does not advance: the
       * intent goes back to open and offers Resume in another worker….
       */
      reason?: string | undefined,
    ) => Effect.Effect<RunStopped, RunRefused>;
    /** The attempts this process is supervising right now, from the fiber map itself. */
    readonly running: Effect.Effect<readonly RunningAttempt[]>;
    /**
     * Resume in another worker… (goal-loop slice 5a, H4g): an open intent, a settled
     * attempt of it to continue from, and the chain worker that runs next. The new attempt
     * gets the "Next-worker handoff" brief about `fromAttemptId` and read-only access to the
     * intent's attempts; the chain carries on after it.
     */
    readonly resume: (
      input: ResumeInput,
    ) => Effect.Effect<RunStarted, RunRefused>;
    /**
     * A steer from a planner round's main agent into a running attempt of its own goal
     * (goal-loop slice 5a, decision 4): delivered with the harness's mid-run steer, then
     * recorded — never the other way round. One per attempt per round.
     */
    readonly steer: (
      input: AttemptSteerInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
    /**
     * Tells the running attempts a committed constraint change names (surface tree ST3b-2):
     * one `constraints-changed` message each, delivered as a steer is — preemptive, under
     * the attempt's lock. Answers how many took it. Never fails: an attempt that is not
     * running here, is finishing, or whose harness does not take the message is skipped
     * and logged; its next compaction, a reopen and the next round's butler cover it.
     */
    readonly tellConstraintChange: (
      targetId: string,
      change: ConstraintChange,
    ) => Effect.Effect<number>;
    /**
     * Tells the running attempts a committed fact change names (surface tree ST4), as
     * {@link tellConstraintChange}: one `facts-changed` message each.
     */
    readonly tellFactChange: (
      targetId: string,
      change: FactChange,
    ) => Effect.Effect<number>;
    /**
     * Tells the running attempts a set option reaches (round contexts4), as
     * {@link tellConstraintChange}: one `permissions-changed` message each, with that part
     * of their scope block as it reads now.
     */
    readonly tellPermissionChange: (
      targetId: string,
      change: PermissionChange,
    ) => Effect.Effect<number>;
    /**
     * A goal-agent session's message into a running attempt of its own goal (goal-loop
     * slice 6a, `message_worker`): the steer's delivery — preemptive, under the attempt's
     * lock — then recorded with the session. A critical one arrives here only once the
     * operator chose Approve once (`plan/criticalActions.ts`).
     */
    readonly goalMessage: (
      input: GoalWorkerMessageInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
    /**
     * The operator's message into a running attempt, from its page (bug-forge C3, A12 W2):
     * delivered as the goal agent's is — preemptive, under the attempt's lock, so it lands
     * at the worker's next step boundary on top of its current step — and **never stored**:
     * no row, no event, no log line with its words. A page watching the attempt gets it as a
     * live item; the harness's transcript holds it after. Refused while the attempt winds
     * down, once its turn is over, or when nothing runs under it here.
     */
    readonly operatorMessage: (input: {
      readonly targetId: string;
      readonly attemptId: string;
      readonly message: string;
    }) => Effect.Effect<
      { readonly sentAt: number; readonly delivered: boolean },
      AttemptMessageRefused
    >;
    /**
     * The operator's messages this process delivered into a running attempt that its
     * harness's transcript does not hold yet (bug-forge C3 fix 2, L1): a Pi worker takes a
     * message only at its step's end, so until then a reload's replay would not show it.
     * **In memory only**, as the conversations' queued steers are: never a row, an event or a
     * log line. `written` is every message id the transcript just read holds; those are
     * dropped here, as is one the harness took a while ago, and the whole attempt's once its
     * run ends.
     */
    readonly untakenMessages: (input: {
      readonly targetId: string;
      readonly attemptId: string;
      readonly written: ReadonlySet<string>;
    }) => Effect.Effect<readonly UntakenOperatorMessage[]>;
    /**
     * The startup half of "the chain survives a restart": every intent whose chain is
     * waiting on a settled attempt is driven on from its stored position. Each target comes
     * with its workspace and the sessions' title.
     */
    readonly resumeChains: (
      targets: readonly ({ readonly targetId: string } & Placement)[],
    ) => Effect.Effect<number>;
    /**
     * Delivers the verdict an intent's **parked** worker is owed (findings loop F6c): a
     * continuing attempt takes the claim from the parked one and reopens its harness
     * session, its first message carrying the verdict, the notes in full and the next step.
     * A session that cannot be reopened falls back to a fresh worker on the intent, told
     * the same — except after an acceptance, which completes the intent with no worker.
     *
     * - `woken`: an attempt started, in the reopened session or a fresh one.
     * - `released`: nothing could start; the claim was let go by the chain's own rules
     *   (the intent completed on its accepted report, or went back to open for the
     *   operator, the verdict still owed to whoever runs it next).
     * - `no_place`: the target runs as many attempts as it may. The worker stays parked.
     * - `waiting`: its goal is not running, the chain is busy, or the start was refused
     *   for a reason that is not the worker's. The worker stays parked; the next check
     *   tries again.
     * - `not_due`: the intent's worker is not parked, or is owed nothing.
     *
     * A wake takes a place under the target's cap like any start. Never fails.
     */
    readonly wake: (
      place: {
        readonly targetId: string;
        readonly intentId: string;
      } & Placement,
    ) => Effect.Effect<WakeOutcome>;
    /**
     * Stop worker… on a **parked** attempt (findings loop F6c): nothing of it runs, so
     * there is no fiber to interrupt. The stop is recorded on its row as the operator's,
     * and its chain's step releases the claim by a stop's own rules: the review goes on,
     * an acceptance still completes the intent, and a return or a dismissal waits on the
     * goal page for the worker the operator starts next. `undefined` when the attempt is
     * not a parked one of this target — {@link stop} answers for everything else.
     */
    readonly stopParked: (
      input: {
        readonly targetId: string;
        readonly attemptId: string;
        readonly reason?: string | undefined;
      } & Placement,
    ) => Effect.Effect<RunStopped | undefined>;
    /**
     * A positive of this intent was checked or decided (findings loop F4): if the intent
     * was held open for it and nothing of it is unchecked any more, its claim goes back to
     * the attempt that held it and that attempt's chain step runs again — a positive that
     * stands completes the intent, one that was dismissed hands on to the next worker.
     * Changes nothing for an intent that is not held. Never fails.
     */
    readonly afterTriage: (
      place: {
        readonly targetId: string;
        readonly intentId: string;
      } & Placement,
    ) => Effect.Effect<void>;
    /**
     * A planner round's main agent stops a stray worker of its own goal (goal-loop slice 6c,
     * `stop_attempt`): the stop message is delivered first, if the harness still takes it,
     * then the stop is recorded — "Stopped by planner", with the reason, the message and the
     * round — and the attempt is interrupted on the same path as an operator's stop. Its
     * chain then moves on to the next worker, the stop message as its handoff note.
     */
    readonly plannerStop: (
      input: AttemptStopInput,
    ) => Effect.Effect<AttemptStopped, AttemptStopRefused>;
    /**
     * Every attempt this process holds, from its start until its chain step has let it go
     * (goal-loop slice 6c): what automatic dispatch counts against each goal's "Run at most"
     * and the target's "Run at most (whole target)" (goal port W1). A starting attempt
     * counts, and so does one writing its handoff summary.
     */
    readonly active: Effect.Effect<readonly ActiveRun[]>;
    /**
     * Asks one running attempt of a goal to wind down (slice 6d): its goal was paused,
     * ended or completed. The "Pause wind-down request" is delivered as a steer is — at the
     * worker's next step boundary — and recorded after; its turn is then waited for, and the
     * attempt settles `interrupted` and does not advance its chain. A start still starting is
     * stopped instead; an attempt whose turn already ended is left to its chain step, whose
     * result counts as usual. Never fails; runs in this layer's scope, not the caller's.
     */
    readonly windDown: (input: WindDownInput) => Effect.Effect<WindDownAsked>;
    /**
     * Stops one attempt by force when its wind-down's window ran out (slice 6d): every tool
     * call in flight is recorded as an uncertain outcome, then the attempt is
     * interrupted on the operator's path without being called "Stopped by you". Never fails.
     */
    readonly forceStop: (
      attemptId: string,
      /** The wind-down's reason, for a start it stops (absent: a pause). */
      why?: AttemptWindDownWhy | undefined,
    ) => Effect.Effect<void>;
    /**
     * Ends every worker session of a goal this process still holds whose run is over, and
     * revokes every credential of its settled attempts (slice 6d): what a wind-down does last.
     * A run still going, or still in its chain step, is left to its own fiber. Answers how
     * many sessions it ended.
     */
    readonly endGoalSessions: (input: {
      readonly targetId: string;
      readonly goalId: string;
    }) => Effect.Effect<number>;
  }
>()("bit/run/RunSupervisor") {
  /**
   * The supervisor over whichever harnesses a server configures.
   *
   * Requires a {@link HarnessResolver}, which is what keeps "this deployment can start
   * runs" a layer question rather than a runtime one. A process with no harness at all
   * provides {@link RunSupervisor.unavailable} instead and refuses every start by name; a
   * process whose *configured* harnesses did not come up builds this and refuses each start
   * naming the instance and what it said, which is the more useful answer.
   *
   * **The requirement moved up a level and nothing below it changed.** `startHalf`, the
   * narration drain, the settlement and the interrupt are still written against one
   * {@link AgentHarness} taken from context, so none of them can enumerate instances or
   * branch on a driver. {@link supervise} resolves once and provides it; see the note
   * there.
   */
  static readonly layer: Layer.Layer<
    RunSupervisor,
    never,
    | HarnessResolver
    | TargetStores
    | McpCredentials
    | WorkerEndpoints
    | RunNarrations
  > = Layer.effect(
    RunSupervisor,
    // `Effect.suspend` because `make` closes over this class and this class's static
    // initialiser names `make`: deferring the reference breaks a genuine circular
    // initialisation rather than papering over an ordering accident.
    Effect.suspend(() => make()),
  );

  /**
   * The supervisor with a different bound on asking the harness during settlement.
   *
   * Exists for tests that have to watch a shutdown *not* wait: ten seconds is the right
   * answer for an operator and an unusable one for a suite, and a test that waited it out
   * per in-flight run would be thirty seconds of nothing. Nothing in the server passes
   * this — the same arrangement, and the same reason, as `TargetStores.layerWith`.
   */
  static readonly layerWith = (options: {
    readonly askTimeout: Duration.Input;
    /** How long a finishing worker gets to write its handoff summary. */
    readonly summaryTimeout?: Duration.Input | undefined;
    /** {@link WORKER_END_GRACE}, shorter for a suite. */
    readonly endGrace?: Duration.Input | undefined;
    /** {@link TAKEN_HOLD_MS}, shorter for a suite. */
    readonly takenHoldMs?: number | undefined;
  }): Layer.Layer<
    RunSupervisor,
    never,
    | HarnessResolver
    | TargetStores
    | McpCredentials
    | WorkerEndpoints
    | RunNarrations
  > =>
    Layer.effect(
      RunSupervisor,
      Effect.suspend(() => make(options)),
    );

  /**
   * A supervisor for a process that has no harness to drive.
   *
   * Every start is refused `no_harness` with a sentence an operator can act on. This
   * exists so that a server whose configured harness is missing or unauthenticated still
   * boots, still serves the browser API, still sweeps the fleet and still reconciles —
   * rather than failing to start because one subsystem is unavailable. `running` is empty
   * and `stop` refuses, both of which are true.
   */
  static readonly unavailable: Layer.Layer<RunSupervisor> = Layer.succeed(
    RunSupervisor,
    RunSupervisor.of({
      start: () =>
        Effect.fail(
          new RunRefused({
            reason: "no_harness",
            detail:
              "this server has no agent harness, so there is nothing to run a worker in: either the harness HARNESS names could not be started, or it was switched off with HARNESS=0. Check that the harness is installed and authenticated, then restart.",
          }),
        ),
      // Refused for the same reason a start is, and it matters on the recovery path: a
      // server with no harness still sweeps, so it can reach the point of owing a
      // continuation. It cannot run one, and the outbox row records that refusal rather
      // than being dropped.
      continueAttempt: (input) =>
        Effect.fail(
          new RunRefused({
            reason: "no_harness",
            detail: `this server has no agent harness, so attempt ${input.replacesAttemptId}'s slice cannot be carried on here: either the harness HARNESS names could not be started, or it was switched off with HARNESS=0`,
          }),
        ),
      stop: (attemptId) =>
        Effect.fail(
          new RunRefused({
            reason: "unknown_attempt",
            detail: `nothing is running under ${attemptId}: this server has no agent harness, so it has started nothing`,
          }),
        ),
      running: Effect.succeed([]),
      resume: (input) =>
        Effect.fail(
          new RunRefused({
            reason: "no_harness",
            detail: `this server has no agent harness, so intent ${input.intentId} cannot be resumed in another worker here`,
          }),
        ),
      steer: (input) =>
        Effect.fail(
          new AttemptSteerRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
          }),
        ),
      // No harness, so no worker runs here: nobody to tell.
      tellConstraintChange: () => Effect.succeed(0),
      tellFactChange: () => Effect.succeed(0),
      tellPermissionChange: () => Effect.succeed(0),
      goalMessage: (input) =>
        Effect.fail(
          new AttemptSteerRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
          }),
        ),
      operatorMessage: (input) =>
        Effect.fail(
          new AttemptMessageRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is not running here: this server has no agent harness, so nothing was sent`,
          }),
        ),
      untakenMessages: () => Effect.succeed([]),
      resumeChains: () => Effect.succeed(0),
      // No chain is driven without a harness: an intent held open by triage stays held.
      afterTriage: () => Effect.void,
      // Nor is anyone woken: a parked worker stays parked.
      wake: () => Effect.succeed("waiting" as const),
      stopParked: () => Effect.succeed(undefined),
      plannerStop: (input) =>
        Effect.fail(
          new AttemptStopRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
          }),
        ),
      active: Effect.succeed([]),
      windDown: () => Effect.succeed({ _tag: "not_running" } as const),
      forceStop: () => Effect.void,
      endGoalSessions: () => Effect.succeed(0),
    }),
  );
}

/** One attempt asked to wind down (slice 6d). */
export interface WindDownInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly attemptId: string;
  readonly why: AttemptWindDownWhy;
  /** Whole minutes it has left, for the request's words. */
  readonly minutes: number;
}

/**
 * What asking came to: `delivered` — the request is in its session (recorded at `at`, the
 * attempt's own clock); `undelivered` — the harness would not take it, and the attempt is
 * force-stopped when its window runs out; `stopping` — it was still starting and was stopped;
 * `finishing` — its turn had already ended and its chain step runs as usual; `not_running`.
 */
export type WindDownAsked =
  | { readonly _tag: "delivered"; readonly at: number }
  | { readonly _tag: "undelivered"; readonly at: number }
  | { readonly _tag: "stopping" }
  | { readonly _tag: "finishing" }
  | { readonly _tag: "not_running" };

/** One attempt a goal has in flight in this process (goal-loop slice 6c). */
export interface ActiveRun {
  readonly targetId: string;
  readonly goalId: string;
  readonly intentId: string;
  readonly attemptId: string;
}

/**
 * What an attempt's refusal adds when it named an instance this server does not configure.
 * The resolver's own sentence stops at the instances it does drive, because a planner
 * stage or a goal chat is refused with it too and has no attempt to be pinned.
 */
export const ATTEMPT_PINNED_SENTENCE =
  "An attempt is pinned to the instance it started on, so a run on a different harness is a new attempt rather than a retarget.";

/**
 * Collapses everything the start half can fail with into one typed refusal.
 *
 * The call sites below produce four error types from three subsystems, and the HTTP
 * surface needs one. The mapping keeps the distinction that matters to an operator — is
 * this target's database the problem, or the harness, or my request — and discards the
 * ones that only matter to us, which go to the log with their structure intact.
 */
/**
 * What of a start's failure is handed to the error reporter (er fix 1, M3): the cause
 * when a harness refused (its process or its provider — an expired key) or a defect
 * broke the start; `undefined` for a stop, and for a refusal of bit's own — an intent
 * no longer open, a target unavailable — which its caller is answered with and the UI
 * shows.
 */
const reportedStartFailure = (
  cause: Cause.Cause<unknown>,
): Cause.Cause<unknown> | undefined =>
  Cause.hasDies(cause) ||
  cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isHarnessSide(reason.error),
  )
    ? cause
    : undefined;

const refuse = (
  error: {
    readonly _tag: string;
    readonly message?: string;
    readonly reason?: string;
    readonly detail?: string;
    readonly configured?: boolean | undefined;
  },
  /**
   * Whether the run carries on an attempt that started — a continuation or a Resume — so
   * an instance no longer configured is said with {@link ATTEMPT_PINNED_SENTENCE}. A run
   * before any attempt started (an operator's Run, a chain worker's skip) has nothing
   * pinned, and the sentence would be wrong there (goal port P6, P5 review F6/Q1).
   */
  options?: { readonly pinned: boolean },
): RunRefused => {
  switch (error._tag) {
    // One reason each, taken from the one the store gave. A `ClaimRefused` is never mapped
    // by its sentence and never defaulted into a reason it did not state.
    case "ClaimRefused": {
      const detail =
        error.detail ?? error.message ?? "that intent cannot be run";
      switch (error.reason) {
        case "no_such_intent":
          return new RunRefused({ reason: "intent_not_found", detail });
        case "other_target":
          return new RunRefused({ reason: "intent_wrong_target", detail });
        case "not_open":
          return new RunRefused({ reason: "intent_not_open", detail });
        case "goal_not_active":
          return new RunRefused({ reason: "goal_not_active", detail });
        default:
          return new RunRefused({ reason: "store_unavailable", detail });
      }
    }
    case "FleetError":
      return new RunRefused({
        reason: "target_unavailable",
        detail: error.message ?? "that target's database could not be opened",
      });
    // The attempt's own folder could not be made (goal port W1): the target's folder is the
    // problem, said with the path; nothing was written.
    case "FolderUnavailable":
      return new RunRefused({
        reason: "target_unavailable",
        detail: `${error.message ?? "the attempt's folder could not be made"}; nothing was started`,
      });
    case "HarnessTransportError":
    case "HarnessDecodeError":
      return new RunRefused({
        reason: "harness_unreachable",
        detail: error.message ?? "the agent harness did not answer",
      });
    // Kept apart from `harness_unreachable` because nothing was asked: naming an instance
    // this server does not configure, or one whose harness did not come up, is a fact
    // about our configuration, and reporting it as "the harness did not answer" would send
    // an operator to look at the wrong thing.
    case "HarnessNotReady":
      return new RunRefused({
        reason: "harness_not_ready",
        detail:
          error.configured === false && options?.pinned === true
            ? `${error.message} ${ATTEMPT_PINNED_SENTENCE}`
            : (error.message ??
              "that harness instance is not usable on this server"),
      });
    /*
     * A replacement attempt's own refusals, from `openReplacementAttempt`: there is no such
     * predecessor, it is still `running`, it belongs to another slice, or the new id is
     * already in use. The store's own sentence is carried through rather than translated,
     * because none of these is a request an operator made — a continuation is this server's
     * own dispatch (S7) — and the useful audience is the log line and the outbox row's
     * `last_error`.
     */
    // The worker's agent is not in the target's loaded set (goal port slice F): refused by
    // name, as a worker definition this target does not have.
    case "AgentUnavailable":
      return new RunRefused({
        reason: "definition_unavailable",
        detail: error.message ?? "that worker is not in this target's agents",
      });
    case "MutationError":
      return new RunRefused({
        reason: "store_unavailable",
        detail:
          error.detail ??
          error.message ??
          "a replacement attempt could not be opened",
      });
    default:
      return new RunRefused({
        reason: "store_unavailable",
        detail:
          error.message ?? "this target's database could not be written to",
      });
  }
};

const make = Effect.fnUntraced(function* (options?: {
  readonly askTimeout?: Duration.Input | undefined;
  readonly summaryTimeout?: Duration.Input | undefined;
  readonly endGrace?: Duration.Input | undefined;
  readonly takenHoldMs?: number | undefined;
}) {
  const askTimeout = options?.askTimeout ?? SETTLEMENT_ASK_TIMEOUT;
  const summaryTimeout = options?.summaryTimeout ?? HANDOFF_SUMMARY_TIMEOUT;
  const endGrace = options?.endGrace ?? WORKER_END_GRACE;
  const takenHoldMs = options?.takenHoldMs ?? TAKEN_HOLD_MS;
  // Read once, where the layer is built: a run's fibers do not carry the reference.
  const windDownWindowMs = yield* WindDownWindow;
  /**
   * The only thing in this file that knows there is more than one harness.
   *
   * It is read here and used in exactly one place — {@link start}, before the run is
   * forked — and the harness it answers with is provided to the run's body. Nothing else
   * below can reach it, which is what keeps every step of a run written against a single
   * {@link AgentHarness} it cannot branch on.
   */
  const resolver = yield* HarnessResolver;
  const stores = yield* TargetStores;
  const credentials = yield* McpCredentials;
  /** Every live session's task and write gate (goal port slice F), when the process has it. */
  const tasks = Option.getOrUndefined(
    yield* Effect.serviceOption(SessionTasks),
  );
  /** Where each settled attempt is announced (slice 6a fix 1), when the process has it. */
  const settlementsHub = yield* Effect.serviceOption(AttemptSettlements);
  /** The goal loop's signals (slice 6c), when the process runs one. */
  const signals = yield* Effect.serviceOption(LoopSignals);
  // Where a wind-down says a triage must be cut short (findings loop F4), when this
  // process runs triage.
  const triageCuts = yield* Effect.serviceOption(TriageCuts);
  // The placement guide's guided set (placement guide round), re-armed on a compaction.
  const placementGuide = yield* Effect.serviceOption(PlacementGuide);
  const endpoints = yield* WorkerEndpoints;
  /** The worker evaluator (round workerfb1), when this process has one. */
  const checks = yield* Effect.serviceOption(WorkerChecks);
  const narrations = yield* RunNarrations;
  // The process's shared registry when one is provided (the round briefing reads it), else
  // one of its own: a supervisor in a test needs nobody to read it.
  const activity = Option.getOrElse(
    yield* Effect.serviceOption(WorkerActivity),
    makeWorkerActivity,
  );
  /** bit's skills (thin briefing D6), handed to each worker session as its role's. */
  const skills = yield* optionalBitSkills;

  /**
   * One entry per running attempt, owned by this layer's scope.
   *
   * Closing that scope interrupts every entry, so a `SIGINT` runs each supervisor's
   * finalizer — settle, revoke — rather than dropping the run on the floor with a live
   * credential behind it.
   *
   * `unknown` as the error type rather than `never`: a supervisor fiber's failures are
   * logged inside it, but typing the map's channel as `never` would force an
   * `Effect.catchCause` that also swallows interruption, which is the one cause this
   * fiber must be allowed to complete with.
   */
  const fibers = yield* FiberMap.make<string, void, unknown>();
  /**
   * Forks into the fiber map with **this layer's** context, captured here.
   *
   * `FiberMap.runtime` reads `Effect.context` at the point it is yielded
   * (`effect/src/FiberMap.ts`), which is here, inside the layer's construction. That is
   * the mechanism behind the sentence at the top of this file: a supervisor does not
   * inherit the request fiber's context or its scope, so there is no way for a response
   * being written to interrupt a run.
   */
  const fork = yield* FiberMap.runtime(fibers)<never>();
  /**
   * This layer's own scope (goal port W1, B1 review L1). A planner's `stop_attempt` runs here,
   * not in the MCP request's fiber: a round stopped or ended while the call was in flight
   * interrupts that fiber, and a stop cut between taking the attempt and interrupting it left
   * the attempt "being stopped" with nothing recorded or stopped, its run parked for good.
   * The request only awaits the stop (slice 6a fix 3's answer to the same class).
   */
  const serviceScope = yield* Effect.scope;
  const detached = <A, E>(body: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.flatMap(Effect.forkIn(body, serviceScope), Fiber.join);

  /** What each supervisor registers so `running` can answer without asking a fiber. */
  const supervised = new Map<string, Supervised>();
  /** Settled attempts whose run is read for a refusal with no run of their own going on. */
  const readAlone = new Map<
    string,
    { attempt: AttemptRow; stopped: boolean }
  >();
  /** Operator messages this process has sent, for their ids (fix 2). */
  let operatorSends = 0;
  /**
   * The operator's messages each running attempt was sent and its transcript does not hold
   * yet (bug-forge C3 fix 2, L1), by attempt then message id, with when the harness took each.
   * In memory only; emptied as the transcript shows them and when the run ends.
   */
  const untaken = new Map<
    string,
    {
      readonly targetId: string;
      readonly messages: Map<
        string,
        UntakenOperatorMessage & { takenAt: number | undefined }
      >;
    }
  >();
  /**
   * Every attempt whose supervisor is forked, from its first moment to its last (fix 3, F1):
   * Stop worker… on one still starting, before it is in {@link supervised}, says whose it
   * was rather than answering for nothing.
   */
  const startingRuns = new Map<
    string,
    {
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId: string;
    }
  >();
  /**
   * Starts that were stopped and are still ending their half-made session (goal port D1, W1
   * review L2): they keep their place under the target's cap until that end has run, and a
   * refusal naming one says so rather than calling it running.
   */
  const releasingStarts = new Set<string>();
  /**
   * A planner's stop waiting for its attempt to settle (slice 6c): answered by the run's
   * finalizer once the row is settled, so `stop_attempt` answers with the settlement
   * without waiting out the chain's next start.
   */
  const settledAnswers = new Map<string, Deferred.Deferred<string>>();
  /**
   * Why a start was stopped before it ran (5a review 4, L1 and nit 2): the operator's own
   * Stop worker… on it, with the reason they gave, or the chain step it was started from
   * being stopped — Stop worker… on the finishing worker — which stops this start with it.
   * Read once by its cleanup ({@link abandonUnstarted}), then dropped.
   */
  /**
   * A Stop on a start that is still starting (5a review 4, L3): answered once its row is
   * settled, its credential revoked and its claim given back, rather than once its session
   * is ended, which follows in the run's own fiber.
   */
  const stopAnswers = new Map<string, Deferred.Deferred<void>>();
  const startStops = new Map<
    string,
    | { readonly by: "operator"; readonly reason: string | null }
    | { readonly by: "chain"; readonly why: string }
  >();
  /**
   * One lock per intent, so its chain steps never overlap: the step that follows a
   * settlement (in the attempt's own fiber) and the startup sweep's.
   */
  const chainLocks = new Map<string, Semaphore.Semaphore>();
  const chainLock = (intentId: string): Semaphore.Semaphore => {
    const held = chainLocks.get(intentId);
    if (held !== undefined) return held;
    const made = Semaphore.makeUnsafe(1);
    chainLocks.set(intentId, made);
    return made;
  };
  /**
   * Set once this layer's scope starts closing — this finalizer is added after both fiber
   * maps, so it runs before they are torn down. A run settled by a shutdown does not drive
   * its chain on: the startup sweep does, from the stored position.
   */
  let closing = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closing = true;
    }),
  );
  /**
   * Each attempt's session as `createSession` handed it out, kept until the session is
   * ended: a harness ends only a `SessionRef` it recognises by identity.
   */
  const sessionRefs = new Map<
    string,
    {
      readonly ref: SessionRef;
      readonly harness: AgentHarness["Service"];
      /** Whose goal it works (slice 6d): what a wind-down's last step ends. */
      readonly goalId: string;
      readonly targetId: string;
    }
  >();
  /*
   * Until goal port W1 a target's folder held one run at a time (`workspace_busy`): OpenCode
   * registered bit's MCP endpoint per folder and the removed policy gate audited per folder,
   * so two attempts in one folder could be mixed up. A Claude Code session gets its own MCP
   * server and bearer, and a Pi process its own extension and credential, so they cannot:
   * each attempt now works in a folder of its own (`attempts/<attempt-id>/`) and what a
   * target runs at once is its "Run at most (whole target)", below.
   */

  /**
   * The attempts of a target this process holds, one per intent (goal port W1): what "Run at
   * most (whole target)" counts. An attempt counts from its start until its chain step lets
   * it go, so a handoff summary counts; a chain's next worker is the same intent, so it
   * takes its finishing worker's place rather than a second one. `exceptIntent` is the
   * intent being started, which never counts against itself.
   */
  const targetHolders = (
    targetId: string,
    exceptIntent: string,
  ): readonly {
    readonly attemptId: string;
    readonly goalId: string;
    readonly intentId: string;
  }[] => {
    const byIntent = new Map<
      string,
      { attemptId: string; goalId: string; intentId: string }
    >();
    for (const held of supervised.values())
      if (held.targetId === targetId && held.intentId !== exceptIntent)
        byIntent.set(held.intentId, {
          attemptId: held.attemptId,
          goalId: held.goalId,
          intentId: held.intentId,
        });
    for (const [attemptId, starting] of startingRuns)
      if (
        starting.targetId === targetId &&
        starting.intentId !== exceptIntent &&
        !byIntent.has(starting.intentId)
      )
        byIntent.set(starting.intentId, {
          attemptId,
          goalId: starting.goalId,
          intentId: starting.intentId,
        });
    return [...byIntent.values()];
  };

  /**
   * Takes a place under the target's "Run at most (whole target)" for one starting attempt,
   * or answers the refusal naming what runs (goal port W1). Synchronous, so the check and the
   * place taken are one step: two starts in the same tick cannot both see room for one.
   */
  const takeTargetPlace = (
    input: { readonly targetId: string; readonly intentId: string },
    ids: { readonly attemptId: string; readonly goalId: string },
    cap: number,
  ): Effect.Effect<RunRefused | undefined> =>
    Effect.sync(() => {
      const holders = targetHolders(input.targetId, input.intentId);
      if (holders.length >= cap) {
        const named = holders
          .map(
            (held) =>
              `attempt ${held.attemptId} (intent ${held.intentId}, goal ${held.goalId})${releasingStarts.has(held.attemptId) ? ", which was stopped and is still releasing its place: its half-started session is being ended" : ""}`,
          )
          .join("; ");
        // Only stopped starts hold the places (W1 review L2): the operator was just told they
        // are stopped, so the refusal says they are releasing, not running.
        const allReleasing = holders.every((held) =>
          releasingStarts.has(held.attemptId),
        );
        return new RunRefused({
          reason: "target_at_capacity",
          detail: allReleasing
            ? `target '${input.targetId}' runs at most ${String(cap)} attempt${cap === 1 ? "" : "s"} at once across its goals, and its place${holders.length === 1 ? " is" : "s are"} still held: ${named}. Try again in a moment; nothing was started.`
            : `Nothing was started: this target runs at most ${String(cap)} attempt${cap === 1 ? "" : "s"} at once across all its goals, and ${String(holders.length)} ${holders.length === 1 ? "is" : "are"} running. Wait for one to end, stop one, or raise the target's "Run at most (whole target)" in Target settings; a goal's own "Run at most" does not lift it. Running now: ${named}.`,
        });
      }
      startingRuns.set(ids.attemptId, {
        targetId: input.targetId,
        goalId: ids.goalId,
        intentId: input.intentId,
      });
      return undefined;
    });

  /**
   * Gives a start's place under the target's cap back when it never ran (goal port W1), and
   * asks the goal loop for a check of the target (goal port D1, W1 review L1): another goal's
   * waiting intent may start now rather than on an unrelated signal or its heartbeat. Asked
   * after a stop, and after a failed start the operator made; it cannot loop, since a start
   * the operator stopped leaves its intent paused, not dispatchable. The loop's own refused
   * start stays silent: its check carries on to the next intent anyway, and a start that keeps
   * failing must not ask for the check that retries it.
   */
  const giveBackStartPlace = (
    input: Dispatch,
    ids: {
      readonly goalId: string;
      readonly intentId: string;
      readonly attemptId: string;
    },
    stopped: boolean,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      startingRuns.delete(ids.attemptId);
      releasingStarts.delete(ids.attemptId);
      return closing || (!stopped && input.startedAutomatically === true)
        ? Effect.void
        : announce(signals, {
            _tag: "placeFreed",
            targetId: input.targetId,
            goalId: ids.goalId,
            intentId: ids.intentId,
          });
    });

  /**
   * What each run settled to, written by the supervisor's finalizer.
   *
   * Exists so {@link stop} can report the settlement it caused without re-reading the
   * row: `Fiber.interrupt` awaits the finalizer, so by the time stop looks here the entry
   * is there. Bounded by keeping only the last {@link SETTLEMENT_MEMORY} runs, because
   * this is a courtesy for a response body and not a record — the record is the attempt
   * row and its `attempt.settled` event.
   */
  const settlements = new Map<
    string,
    { status: AttemptTerminalStatus; grants: number }
  >();
  const remember = (
    attemptId: string,
    outcome: { status: AttemptTerminalStatus; grants: number },
  ): void => {
    settlements.set(attemptId, outcome);
    while (settlements.size > SETTLEMENT_MEMORY) {
      const oldest = settlements.keys().next().value;
      if (oldest === undefined) break;
      settlements.delete(oldest);
    }
  };

  /**
   * The start half: everything up to, but not including, the prompt.
   *
   * The prompt is one step further out, in {@link supervise}, because the narration
   * subscription has to be opened first — `event.subscribe()` is live-only, so prompting
   * before subscribing throws away the beginning of the run. Everything here is the part
   * that has to be true *before* a prompt is a defensible thing to send: the row exists,
   * the session exists, a credential is bound to its fence, and our endpoint is registered
   * on the harness under that credential.
   *
   * The order is the one `runWorkerPhase`'s header states, with one change —
   * **the session id is minted here and written before the session exists.**
   *
   * `openWorkerSession` seeds the attempt with `harnessSessionId: null`, creates the
   * session, then binds the real id. A process that died between the second and third
   * steps left a live harness session that no attempt row pointed at: recovery sweeps
   * attempt rows, so nothing would ever look at it again. Every driver takes the id it is
   * handed (`newSessionId`), so the window closes: the row names the session first, and the
   * worst case becomes an attempt pointing at a session that was never created — which
   * recovery already handles by asking the harness, being told `missing`, and recording
   * `uncertain`.
   *
   * The returned id is compared against the one we asked for anyway. If a future harness
   * silently ignores `id` this rebinds to the real one and says so in the log, rather
   * than leaving the database naming a session nobody has.
   *
   * Everything after the seed is in the fiber's scope, which is why this runs inside the
   * supervisor rather than in the request: the credential is an `acquireRelease`, and
   * issuing it into the request's scope would revoke it the moment the response was
   * written.
   */
  const startHalf = Effect.fnUntraced(function* (
    input: Dispatch,
    ids: {
      readonly goalId: string;
      readonly intentId: string;
      readonly attemptId: string;
      readonly workerId: string;
    },
  ) {
    // From context, not from a parameter and not from the layer: `supervise` provides the
    // one instance this run was resolved to, so this function is written against a single
    // harness and has no way to reach another.
    const harness = yield* AgentHarness;
    const store = yield* stores.open(input.targetId);
    const urls = yield* endpoints.urls;

    /*
     * V2(chat): the pre-execution policy gate was installed into the workspace here, first,
     * before the attempt row, through the harness's `installGate`; a workspace it would
     * not install into refused the run (`workspace_ungated`). Removed 2026-11-06 at the
     * operator's request, to be redone; the plan's "Policy gate removed" entry names the
     * last commit that had it.
     */

    /*
     * The attempt's own folder (goal port W1), made before its row is written — filesystem
     * work, outside any transaction — so a folder that cannot be made refuses the start with
     * nothing recorded. Never deleted by bit: what the worker left there is the operator's.
     */
    const cwd = input.folder ?? input.workspace;
    if (input.folder !== undefined) {
      const folder = input.folder;
      yield* Effect.try({
        try: () => {
          mkdirSync(folder, { recursive: true });
        },
        catch: (cause) => ({
          _tag: "FolderUnavailable" as const,
          message: `the attempt's folder ${folder} could not be made: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
      });
    }

    // Minted by the harness, in the harness's own format: the Claude Agent SDK requires a
    // UUID. It is not ours to invent, and the
    // decision to mint one *before* the row is written is what closes the window below.
    // A reopen (bug-forge C4) works in the paused attempt's session, under its id.
    const harnessSessionId = input.reopen?.sessionId ?? harness.newSessionId();
    const model = input.model ?? harness.instance.defaultModel;
    // Which provider and model the evidence records. Harness-specific — Pi routes a model
    // through a named provider of its own, a Claude Code instance has one — and asked here
    // rather than taken from `createSession`'s answer because the row is written first.
    const provenance = harness.modelProvenance(model);
    // Resolved against *this* model's descriptors; see `resolveSessionModelOptions`.
    const modelOptions = yield* resolveSessionModelOptions(
      harness,
      model,
      input.modelOptions,
      "the run",
    );

    /*
     * The attempt row, and the one branch in this function.
     *
     * **An ordinary start seeds**: the goal and the intent already exist — the claim in
     * `begin` proved it — so every insert in `seedAttempt` but the attempt's own is an
     * `ON CONFLICT(id) DO NOTHING` that matches and writes nothing. The text passed for
     * them is therefore never stored; it is the claimed intent's own, so it is correct
     * even in the case where it would matter. `supervisor.test.ts` asserts the goal and
     * intent counts do not move.
     *
     * **A continuation opens a replacement** (S7.3). Same shape, one extra fact recorded:
     * `replaces_attempt_id`, which is the only link between the interrupted attempt and
     * this one. It is not a seed with a column set afterwards, and that matters — the
     * store's `openReplacementAttempt` does every check and the insert in one transaction,
     * because a replacement whose link was written separately is indistinguishable from a
     * worker simply starting fresh. It also refuses to replace an attempt that is still
     * `running`, which is the durable half of "terminalize first, then continue": if the
     * sweep had not moved that row, this call writes nothing.
     */
    const authority =
      input.replaces === undefined
        ? yield* store.seedAttempt({
            targetId: input.targetId,
            goalId: ids.goalId,
            goal: input.goal,
            intentId: ids.intentId,
            question: input.question,
            attemptId: ids.attemptId,
            workerId: ids.workerId,
            // Pinned here and never updated: moving work to another harness is a
            // replacement attempt, not a retarget.
            harnessInstanceId: harness.instance.instanceId,
            providerId: provenance.providerId,
            modelId: provenance.modelId,
            // What the run will actually carry, not what the caller asked for: the same
            // resolved list `createSession` is handed below, so the row cannot record an
            // option that was dropped or a value that fell back. `undefined` here means
            // the operator set nothing and the harness applies its own default, which the
            // row stores as NULL.
            modelOptions: modelOptions ?? null,
            harnessSessionId,
            // Its place in the intent's worker chain (goal-loop slice 5a).
            chain: input.chain,
            definitionId: input.definitionId,
            startedAutomatically: input.startedAutomatically === true,
            folder: input.folder,
            operatorPick: input.operatorPick,
            continuesAttemptId: input.reopen?.fromAttemptId,
            reopenRefused: input.reopenRefused,
            factsRevision: input.factsRevision,
            constraints: input.constraints,
          })
        : yield* store.openReplacementAttempt({
            replacesAttemptId: input.replaces,
            targetId: input.targetId,
            intentId: ids.intentId,
            attemptId: ids.attemptId,
            workerId: ids.workerId,
            harnessInstanceId: harness.instance.instanceId,
            providerId: provenance.providerId,
            modelId: provenance.modelId,
            // This attempt's own, resolved against this attempt's model: a replacement is
            // new work and does not inherit the abandoned attempt's choices, which would
            // record something nobody chose.
            modelOptions: modelOptions ?? null,
            harnessSessionId,
            definitionId: input.definitionId,
            folder: input.folder,
            factsRevision: input.factsRevision,
            constraints: input.constraints,
          });

    /*
     * A reopen (bug-forge C4): nothing of this process holds the paused attempt's session any
     * more, so two processes never write one conversation — every chain step that leaves an
     * attempt resumable ends its session, and waits for that end, before the intent is open
     * to a Resume (the wind-down's handoff, and the stop/cut-off step since C4 fix 1, L1).
     * The harness opens it with `resume`, in the folder it was made in, on this attempt's
     * model and options.
     */
    const session = yield* harness.createSession({
      title: input.title,
      model,
      directory: cwd,
      ...(input.reopen === undefined
        ? { sessionId: harnessSessionId }
        : { resume: harnessSessionId }),
      /*
       * A worker session stays open after its turn (goal-loop slice 5a): when the attempt
       * ends without a positive result, the chain asks the same session for its handoff
       * summary, and on Claude Code a single-turn session's query is closed by then. The
       * chain ends the session once the summary is taken, and again for every attempt of
       * the intent when it reaches its outcome (`endAttemptSession`).
       */
      multiTurn: true,
      // Every worker, built-in or custom, runs as the worker role (slice 6b).
      permissions: sessionPermissions("worker"),
      // Its role's skills, the folder checked against the build first (thin briefing D6),
      // and its intent's worker skills with the text the target holds now (findings F3).
      skills: yield* sessionSkills(skills, stores, {
        role: "worker",
        targetId: input.targetId,
        workerSkills: input.workerSkills,
      }),
      ...(input.systemPrompt === undefined
        ? {}
        : { systemPrompt: input.systemPrompt }),
      // Absent rather than `[]` when nothing was explicitly chosen, so the harness
      // applies its own default instead of being pinned to today's answer.
      ...(modelOptions === undefined ? {} : { options: modelOptions }),
    });
    if (session.id !== harnessSessionId) {
      yield* Effect.logWarning(
        "the harness did not honour the session id it was handed; rebinding the attempt to the id it chose",
        { asked: harnessSessionId, got: session.id },
      );
      yield* store.bindSessionToAttempt(ids.attemptId, session.id);
    }
    // Kept from here on, so a start that ends before it is supervised still ends the session
    // it opened (fix 3, F1), and the chain can end it properly later: a harness recognises
    // its own `SessionRef`s by identity, so a ref rebuilt from the id is one it did not
    // hand out.
    sessionRefs.set(ids.attemptId, {
      ref: session,
      harness,
      goalId: ids.goalId,
      targetId: input.targetId,
    });

    const credential = yield* credentials.issue({
      // A worker attempt, said rather than implied: the credential registry takes a
      // tagged binding, so this call site has to name which kind of authority it is
      // minting and cannot produce a round's or a goal's by leaving a field out.
      _tag: "attempt",
      targetId: input.targetId,
      intentId: ids.intentId,
      attemptId: ids.attemptId,
      harnessSessionId: session.id,
      workerId: ids.workerId,
      // Authority as of now. If recovery fences this attempt while the worker is out,
      // the credential stops working even though the registry still holds it.
      attemptFence: authority.writeFence,
    });
    /*
     * Its task, held for `bit_read_task` while this scope lasts, with the gate on its write
     * tools (goal port slice F). A new revision is told by the gate's refusal alone: nothing
     * is queued into the running worker, which would wake it after its final answer
     * (`agent/sessionTasks.ts`, fix 1 M1).
     */
    if (tasks !== undefined && input.briefing !== undefined) {
      const key = `attempt:${ids.attemptId}`;
      const briefing = input.briefing;
      yield* Effect.acquireRelease(
        tasks.register({
          key,
          role: "worker",
          read: Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (taskStore) =>
              workerTask(taskStore, {
                goalId: ids.goalId,
                intentId: ids.intentId,
                briefing,
              }),
            ),
          ),
        }),
        (registration) => registration.release,
      );
    }

    // The same name in every attempt, so the next worker finds its tools in the prompt cache;
    // the credential is what names this attempt. In `@bit/contracts`, because the live
    // transcript's tool-name reduction is written against it — see `mcpToolName.ts`.
    const serverName = WORKER_MCP_SERVER;
    // An `acquireRelease`, so the registration is taken away when this scope closes —
    // the same scope that revokes the credential, and for the same reason: a revoked
    // credential that leaves a registration behind is an entry that still reads as
    // connected (DECISIONS.md §24.2, caveat 3). Release order is reverse-acquire, so the
    // entry goes first and the token a moment later; both are gone before the scope is,
    // and in between the endpoint is the only thing the dead entry can reach.
    //
    // The release cannot fail the run. Tidy-up that reports an outcome would make a
    // settled attempt look unsettled, so a harness that will not take the removal is
    // logged and nothing more.
    yield* Effect.acquireRelease(
      harness.registerMcpServer(session.id, serverName, {
        url: urls.mcp,
        // Unwrapped and immediately re-wrapped: this is the one place the raw token is
        // touched, to put it in the header of the one request that delivers it. It never
        // reaches the harness's argv or the environment the agent's shells inherit
        // (DECISIONS.md §6, "credentials off argv").
        headers: {
          authorization: Redacted.make(
            `Bearer ${Redacted.value(credential.token)}`,
          ),
        },
        directory: cwd,
      }),
      () =>
        harness.unregisterMcpServer(session.id, serverName).pipe(
          Effect.catch((failure) =>
            Effect.logWarning(
              "a harness would not take back an MCP registration; the credential behind it is revoked either way",
              {
                attemptId: ids.attemptId,
                server: serverName,
                detail: failure.message,
              },
            ),
          ),
        ),
    );

    return { store, harnessSessionId: session.id, provenance };
  });

  /**
   * Publishes one session's narration until it is interrupted or the stream dies.
   *
   * Runs as a child fiber of the supervisor for its whole life, and is **not** what
   * decides the outcome: a stream ending is not an outcome (DECISIONS.md §15). It also counts
   * the attempt's tool calls and keeps its last few, for the round briefing's "Running now"
   * (goal-loop slice 5a, {@link WorkerActivity}).
   */
  /**
   * How an asked attempt's run ended (bug-forge B fix 1, M1), for {@link settle}: `undefined`
   * for one no wind-down asked. Its turn ending is an answer; a force-stop, the operator's
   * stop or the stop of a start is a stop; the server closing under it is not a wind-down
   * that ran its course, and neither is a session lost or a wait that broke.
   */
  const windDownEndOf = (
    held: Supervised | undefined,
    end: SupervisionEnd,
    openCalls: ReadonlyMap<string, string>,
  ):
    | { readonly end: WindDownEnd; readonly openCalls: readonly string[] }
    | undefined => {
    if (held?.windingDown === undefined) return undefined;
    const how: WindDownEnd =
      end._tag === "waited"
        ? "answered"
        : held.forceStopping
          ? "force_stopped"
          : held.stopRequested
            ? "stopped"
            : closing
              ? "server_stopped"
              : end._tag === "stopped"
                ? "stopped"
                : "lost";
    return { end: how, openCalls: [...openCalls.values()] };
  };

  /**
   * Writes an asked attempt's open tool calls to its row (bug-forge B fix 1, M1). One short
   * statement per tool call or result while it winds down, and never fatal: a call that could
   * not be kept is only one a killed server cannot name afterwards.
   */
  const keepOpenCalls = (
    targetId: string,
    attemptId: string,
    calls: ReadonlyMap<string, string>,
  ): Effect.Effect<void> =>
    Effect.scoped(
      Effect.flatMap(stores.open(targetId), (store) =>
        store.recordAttemptOpenCalls({
          attemptId,
          openCalls: callLines([...calls.values()]),
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "a winding-down attempt's open tool calls could not be kept on its row",
          { attemptId, cause },
        ),
      ),
    );

  /* ── A worker that ended its own attempt (bug-forge C3 fix 1, M1) ───────── */

  /**
   * Whether the attempt's worker has ended it with `end_attempt`: what bit already saw, or
   * else its row — the durable record, read for the moment between the end being written and
   * its result reaching the narration. A row that cannot be read is not an end.
   */
  const endRecorded = (held: Supervised): Effect.Effect<boolean> =>
    held.workerEnded !== undefined
      ? Effect.succeed(true)
      : Effect.map(rowEndAt(held), (at) => at !== undefined);

  /** When the attempt's row says its worker ended it, or undefined: none, or unreadable. */
  const rowEndAt = (held: Supervised): Effect.Effect<number | undefined> =>
    Effect.scoped(
      Effect.flatMap(stores.open(held.targetId), (store) =>
        store.loadAttempt(held.attemptId, held.targetId),
      ),
    ).pipe(
      Effect.map((row) =>
        row === undefined || row.end_at === null
          ? undefined
          : Number(row.end_at),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * Ends the turn of a worker that ended its attempt (M1): the harness's own Stop — Claude
   * Code's `interrupt()` (its background tasks too), Pi's `abort` — so its wait returns and
   * the run settles with the recorded verdict. Asked once. A turn that still does not end
   * within {@link askTimeout} is stopped as a Stop stops it, without being called one: the
   * run's finalizer ends the session and settles it.
   */
  const cutAfterEnd = Effect.fnUntraced(function* (
    held: Supervised,
    why: "grace" | "tool_call",
  ) {
    const now = Date.now();
    const go = yield* held.lock.withPermit(
      Effect.sync(() => {
        // The run is over (C4, C3 review 3 L1): its session is not this grace's to touch.
        if (
          held.ending ||
          held.runOver ||
          held.endCutAt !== undefined ||
          supervised.get(held.attemptId) !== held
        )
          return false;
        held.endCutAt = now;
        return true;
      }),
    );
    if (!go) return;
    // Said before asking: on Pi the turn ends (and this fiber with the run's narration)
    // before `abort` answers.
    yield* Effect.logInfo("a worker ended its attempt; bit ends its turn", {
      attemptId: held.attemptId,
      why,
      msSinceEnd:
        held.workerEnded === undefined ? null : now - held.workerEnded,
    });
    const asked = yield* Effect.result(
      Effect.timeout(
        held.harness.interruptSession(held.harnessSessionId),
        askTimeout,
      ),
    );
    if (asked._tag === "Failure")
      yield* Effect.logWarning(
        "bit could not ask the harness to end the turn of a worker that ended its attempt",
        { attemptId: held.attemptId, detail: asked.failure.message },
      );
    yield* Effect.sleep(askTimeout);
    if (held.ending || held.runOver) return;
    const fiber = yield* FiberMap.get(fibers, held.attemptId);
    if (Option.isNone(fiber)) return;
    yield* Effect.logWarning(
      "a worker's turn did not end after its end_attempt and bit's Stop; its run is stopped",
      { attemptId: held.attemptId },
    );
    yield* Effect.forkDetach(Fiber.interrupt(fiber.value));
  });

  /**
   * Marks the attempt ended by its worker (M1), once its row says so: from now on it takes
   * nothing more. True when this call made the mark — the one that logs it and owns the
   * grace — false when it was made already, the row has no end, or the run is ending anyway.
   */
  const markWorkerEnd = Effect.fnUntraced(function* (
    held: Supervised,
    seenBy: "write" | "narration" | "tool_call",
  ) {
    if (held.workerEnded !== undefined) return false;
    const endAt = yield* rowEndAt(held);
    if (endAt === undefined) return false;
    const fresh = yield* held.lock.withPermit(
      Effect.sync(() => {
        if (held.ending || held.workerEnded !== undefined) return false;
        held.workerEnded = Date.now();
        held.endAt = endAt;
        return true;
      }),
    );
    if (fresh)
      yield* Effect.logInfo(
        "a worker ended its attempt with end_attempt; bit ends its turn after a short grace",
        {
          attemptId: held.attemptId,
          seenBy,
          graceMs: Duration.toMillis(endGrace),
        },
      );
    return fresh;
  });

  /**
   * The worker ended its attempt (M1): from now on the attempt takes nothing more, and after
   * {@link endGrace} its turn is ended. Seen first by the write itself ({@link AttemptEnds},
   * bug-forge C3 fix 2) — an end from the worker's own loop or from a Claude Code sub-agent
   * alike — or else by the `end_attempt` result in the worker's narration. Whichever comes
   * second finds the mark made and does nothing, so the grace runs once.
   */
  const noticeWorkerEnd = Effect.fnUntraced(function* (
    attemptId: string,
    seenBy: "write" | "narration",
  ) {
    const held = supervised.get(attemptId);
    if (held === undefined) return;
    if (!(yield* markWorkerEnd(held, seenBy))) return;
    yield* Effect.sleep(endGrace);
    yield* cutAfterEnd(held, "grace");
  });

  /**
   * A tool call after the end ends the turn at once (M1). The backstop of bug-forge C3 fix 2:
   * when bit has not seen the end yet — its announcement and its narrated result both missed
   * — the row is read on this call (one indexed read per tool call until the end is seen), and
   * an end there is marked as seen, with its grace. The turn is cut now only for a call the
   * harness reported **after** the end was written (`at`, the narration's receipt time, past the
   * row's `end_at`): a call made before it but read late is not one the end forbade, and the
   * end_attempt call itself never is.
   */
  const cutOnToolCall = Effect.fnUntraced(function* (
    attemptId: string,
    tool: string | undefined,
    at: number,
  ) {
    const held = supervised.get(attemptId);
    if (held === undefined || held.ending) return;
    const fresh =
      held.workerEnded === undefined
        ? yield* markWorkerEnd(held, "tool_call")
        : false;
    if (held.workerEnded === undefined) return;
    if (tool !== "end_attempt" && held.endAt !== undefined && at > held.endAt) {
      yield* cutAfterEnd(held, "tool_call");
      return;
    }
    // Marked here but not cut: the grace runs from here, as from any other first sight.
    if (fresh) {
      yield* Effect.sleep(endGrace);
      yield* cutAfterEnd(held, "grace");
    }
  });

  /**
   * The narration's half of M1: an `end_attempt` result — the tool's answer reaching the
   * worker — starts the grace if the write's announcement has not; any tool call, the
   * worker's own or one of its sub-agents', ends the turn at once once the attempt has ended
   * (read from the row on that call if bit has not seen the end yet). Each is forked off the
   * narrator, so it never holds the stream up, and dies with the run's narration.
   */
  const watchForWorkerEnd = (
    attemptId: string,
    entry: HarnessNarration,
    callTools: Map<string, string>,
    subagentCalls: Map<string, number>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const detail = entry.detail;
      if (detail._tag === "toolCall") {
        const tool =
          detail.tool === undefined ? undefined : shownToolName(detail.tool);
        if (tool !== undefined) callTools.set(detail.callId, tool);
        return Effect.asVoid(
          Effect.forkChild(cutOnToolCall(attemptId, tool, entry.at)),
        );
      }
      if (detail._tag === "subagent") {
        // A sub-agent's own tool calls reach the narration only as its card's count: one
        // more than last time is a tool call of this session's (fix 2, M1).
        const calls = detail.calls ?? 0;
        const before = subagentCalls.get(detail.callId) ?? 0;
        subagentCalls.set(detail.callId, Math.max(calls, before));
        const newest = detail.lines.at(-1)?.tool;
        return calls > before
          ? Effect.asVoid(
              Effect.forkChild(
                cutOnToolCall(
                  attemptId,
                  newest === undefined ? undefined : shownToolName(newest),
                  entry.at,
                ),
              ),
            )
          : Effect.void;
      }
      if (detail._tag === "toolResult") {
        const tool =
          detail.tool === undefined
            ? callTools.get(detail.callId)
            : shownToolName(detail.tool);
        callTools.delete(detail.callId);
        // Refused or not: the row says whether the attempt has an end.
        if (tool === "end_attempt")
          return Effect.asVoid(
            Effect.forkChild(noticeWorkerEnd(attemptId, "narration")),
          );
      }
      return Effect.void;
    });

  /*
   * The write's half of M1 (bug-forge C3 fix 2): every end_attempt this process commits is
   * announced by the worker endpoint, and the grace starts from it — whether the call came
   * from the worker's own loop or from a sub-agent the narration never shows. Each notice is
   * forked into this layer's scope, so a slow row read never holds the next one up.
   */
  const endsHub = yield* Effect.serviceOption(AttemptEnds);
  if (Option.isSome(endsHub)) {
    const subscription = yield* PubSub.subscribe(endsHub.value.published);
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.flatMap(PubSub.take(subscription), (end) =>
          Effect.andThen(
            // A fact check that disagreed marked its fact (surface tree ST4): the workers
            // the fact reaches are told, now that the end committed.
            Effect.forkIn(
              tellContradiction(end.targetId, end.attemptId),
              serviceScope,
            ),
            supervised.get(end.attemptId)?.targetId === end.targetId
              ? Effect.asVoid(
                  Effect.forkIn(
                    noticeWorkerEnd(end.attemptId, "write"),
                    serviceScope,
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
    );
  }

  /**
   * The harness took held operator messages (fix 2, L1): their hold now runs out, and each
   * leaves the hold on its own once its window has passed (C4, C3 review 3 N2), not only
   * when a page's replay reads it — a long run with no reload keeps no operator's words.
   */
  const noteTaken = (
    attemptId: string,
    entry: HarnessNarration,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (entry.detail._tag !== "taken") return Effect.void;
      const holding = untaken.get(attemptId);
      if (holding === undefined) return Effect.void;
      const noted: string[] = [];
      for (const id of entry.detail.messageIds) {
        const message = holding.messages.get(id);
        if (message !== undefined && message.takenAt === undefined) {
          message.takenAt = entry.at;
          noted.push(id);
        }
      }
      if (noted.length === 0) return Effect.void;
      const drop = Effect.sync(() => {
        for (const id of noted) holding.messages.delete(id);
        if (holding.messages.size === 0 && untaken.get(attemptId) === holding)
          untaken.delete(attemptId);
      });
      return Effect.asVoid(
        Effect.forkIn(
          Effect.andThen(Effect.sleep(Duration.millis(takenHoldMs)), drop),
          serviceScope,
        ),
      );
    });

  /**
   * Claude Code's interrupt marker where bit itself ended the turn after the worker's
   * end_attempt (bug-forge C4, C3 review 3 N3): said as bit's cut, never as a Stop of the
   * operator's — the replay says the same (`attemptNarration.ts`).
   */
  const endCutMarker = (
    attemptId: string,
    entry: HarnessNarration,
  ): HarnessNarration => {
    if (entry.detail._tag !== "marker" || entry.detail.marker !== "interrupted")
      return entry;
    // bit's own cut after end_attempt, a wind-down's force-stop (E, L4), or its server
    // stopping (C4 fix 1, N1): never a Stop.
    const held = supervised.get(attemptId);
    const text =
      held?.endCutAt !== undefined
        ? BIT_ENDED_TURN_TEXT
        : held?.forceStopping === true && !held.stopRequested
          ? WIND_DOWN_FORCE_STOPPED_TEXT
          : closing
            ? SERVER_STOPPED_TURN_TEXT
            : undefined;
    return text === undefined
      ? entry
      : { ...entry, detail: { ...entry.detail, text } };
  };

  /* ── A session its harness compacted (findings loop PC) ─────────────────── */

  /**
   * What the registry's contributors read of a running attempt now (`@bit/prompts`,
   * `sessionState.ts`): what its brief said of its intent ({@link SessionStateBase}), and
   * what bit holds for it at this moment — the observations of the intent a result check
   * contests, what attempts of it claimed that triage dismissed afterwards, and a wind-down
   * it was asked into. A read that fails leaves that part out; the rest is still sent.
   */
  const sessionStateOf = Effect.fnUntraced(function* (held: Supervised) {
    const read = yield* Effect.scoped(
      Effect.flatMap(stores.open(held.targetId), (store) =>
        Effect.gen(function* () {
          const attempts = yield* store.attemptsForIntent(held.intentId);
          const numbered = (attemptId: string): string => {
            if (attemptId === held.attemptId) return "this attempt";
            const at = attempts.findIndex((row) => row.id === attemptId);
            return at < 0 ? "an earlier attempt" : `attempt ${String(at + 1)}`;
          };
          const contested = contestedLines({
            attemptId: held.attemptId,
            intentAttempts: attempts,
            observations: yield* store.observationsForIntent(held.intentId),
            scope: "intent",
            self: "this attempt",
          });
          const dismissed = (yield* store.triagesForIntent(held.intentId))
            .filter(stoppedCounting)
            .map(
              (each) =>
                `- ${lateDismissalLine(each, numbered(each.attemptId))}`,
            );
          // What its system prompt's list says against what reaches it now (surface tree
          // ST3b-2): a change it was told in a message, which a compaction can drop.
          const constraints = yield* store.constraintsForAttempt(
            held.targetId,
            held.attemptId,
            held.intentId,
          );
          // The same for its facts (surface tree ST4): the set its stamp names, reached from
          // its intent's nodes, against what reaches them now. No stamp, no facts block.
          const stamped = (yield* store.loadAttempt(
            held.attemptId,
            held.targetId,
          ))?.facts_revision;
          const factChanges =
            stamped === null || stamped === undefined
              ? []
              : factChangeLines(
                  (yield* store.factsForIntent(
                    held.targetId,
                    held.intentId,
                    stamped,
                  )).given,
                  (yield* store.factsForIntent(held.targetId, held.intentId))
                    .given,
                );
          // A report it has not had the verdict of (findings loop F6b-1): a compaction
          // can drop the report_id it was answered.
          const pendingReport = yield* store.pendingReportOf(held.attemptId);
          // What its task says of a service reached through a host, when that is not what
          // holds now (round contexts4): it was told in a message.
          const permissions = yield* permissionsSince(store, held);
          return {
            permissionRules: permissions?.rules,
            contested: contested.map((line) => `- ${line}`).join("\n"),
            dismissed: dismissed.join("\n"),
            constraintChanges: constraintChangeLines(
              constraints.prompt,
              constraints.now.given,
            ),
            factChanges,
            pendingReport,
            // As it stands now: this session's own positive may have reached something.
            reached: yield* reachedByFinding(
              store,
              held.targetId,
              held.goalId,
              held.intentId,
            ),
          };
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            "what bit holds for a compacted attempt could not be read in full; its message goes without the contested and dismissed notes and its changed constraints and facts",
            { attemptId: held.attemptId, cause },
          ),
          {
            permissionRules: undefined,
            contested: "",
            dismissed: "",
            constraintChanges: [] as readonly string[],
            factChanges: [] as readonly string[],
            pendingReport: undefined,
            reached: held.stateBase?.kind.reached ?? [],
          },
        ),
      ),
    );
    return {
      role: "worker" as const,
      attemptId: held.attemptId,
      question: held.stateBase?.question,
      kind:
        held.stateBase === undefined
          ? undefined
          : { ...held.stateBase.kind, reached: read.reached },
      skills: held.stateBase?.skills,
      contested: { lines: read.contested, heading: CONTESTED_NOW_HEADING },
      dismissed: read.dismissed,
      constraintChanges: read.constraintChanges,
      factChanges: read.factChanges,
      permissionRules: read.permissionRules,
      pendingReport: read.pendingReport,
      windDown:
        held.windingDown === undefined
          ? undefined
          : { why: held.windingDown.why },
    };
  });

  /**
   * Ends an attempt that compacted past its goal's number through the wind-down path (PC):
   * the request every wind-down sends, with `compactions` as its reason, and — since no goal
   * drives this one — its own clock: the attempt is stopped by force when the window runs
   * out, as a goal's wind-down stops it. Its chain step then hands on to the next worker
   * instead of holding the intent in place (`chainStep`, 1b).
   */
  const windDownForCompactions = Effect.fnUntraced(function* (
    held: Supervised,
  ) {
    const windowMs = windDownWindowMs;
    const asked = yield* windDown({
      targetId: held.targetId,
      goalId: held.goalId,
      attemptId: held.attemptId,
      why: "compactions",
      minutes: windowMinutes(windowMs),
    });
    yield* Effect.logInfo(
      "an attempt compacted again after it was asked to hand off; it is wound down",
      {
        attemptId: held.attemptId,
        asked: asked._tag,
        // False at the bound (R2-2): wound down with no request taken.
        requestTaken: held.handOffAsked,
      },
    );
    // Nothing more is asked of it: the requests still out are nobody's to wait for (R2-9).
    held.handOffRequests.clear();
    if (asked._tag !== "delivered" && asked._tag !== "undelivered") return;
    const left = Math.max(0, asked.at + windowMs - Date.now());
    yield* Effect.forkIn(
      Effect.andThen(
        Effect.sleep(Duration.millis(left)),
        Effect.suspend(() =>
          // Still this run, and wound down for this: a goal's own wind-down that came
          // first keeps its own clock.
          supervised.get(held.attemptId) === held &&
          !held.runOver &&
          held.windingDown?.why === "compactions"
            ? forceStop(held.attemptId, "compactions")
            : Effect.void,
        ),
      ),
      serviceScope,
    );
  });

  /**
   * Everything bit does about one compaction of a worker's session, once the record says it
   * is new: the message built from what the session must not lose, when its goal re-sends
   * state; the request to hand off from the goal's number on, until its session has taken
   * one; the wind-down at a compaction after that (`asked`, as the narration stood when
   * this compaction was reported — PC fix 1, n1), or at the number plus three whatever was
   * taken (`HAND_OFF_BOUND` — PC fix 2, R2-2).
   *
   * The message fills one slot of the session (`COMPACTION_SLOT`, PC-2): on Pi, which hands
   * a session one steer per step, it takes the place of an earlier one still queued.
   *
   * Nothing is sent into a run that is over or that its worker ended. A compaction that
   * landed with no turn running (Pi compacts after a turn's end; a manual one on Claude
   * Code) is answered too, as a **queued** message: the worker has not ended its attempt, so
   * the turn that message opens is the one its end_attempt reminder would have opened, with
   * its state in it. Delivered under the attempt's lock, like every steer, so it lands
   * before the run stops waiting or not at all. Never fails: a compaction bit could not
   * answer is logged.
   */
  const afterCompaction = Effect.fnUntraced(function* (
    held: Supervised,
    signal: NarratedCompaction,
    count: number,
    asked: boolean,
  ) {
    const row = yield* Effect.scoped(
      Effect.flatMap(stores.open(held.targetId), (store) =>
        store.loadAttempt(held.attemptId, held.targetId),
      ),
    ).pipe(Effect.orElseSucceed(() => undefined));
    // As stamped at its start: the goal's settings now are not this attempt's.
    const resendState = row?.compaction_resend !== 0;
    const handOffAfter = row?.compaction_handoff_after ?? null;
    const step = compactionStep({
      count,
      handOffAfter,
      windingDown: held.windingDown !== undefined,
      asked,
    });
    /*
     * The request is owed from here until the session takes one (n1), whatever this
     * compaction goes on to send: the row says so, and `noteHandOffTaken` clears it. Marked
     * before anything can return, so a request that is never sent never reads as asked.
     */
    if (handOffDue({ count, handOffAfter, asked }))
      yield* Effect.scoped(
        Effect.flatMap(stores.open(held.targetId), (store) =>
          store.markCompactionOwed(held.harnessSessionId, signal.id),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "a compaction's hand-off request could not be marked as still owed; the attempt's page may say it was asked before it was",
            { attemptId: held.attemptId, compactionId: signal.id, cause },
          ),
        ),
      );
    const quiet = (why: string) =>
      Effect.logInfo("a worker's session was compacted; nothing is sent", {
        attemptId: held.attemptId,
        compactionId: signal.id,
        count,
        why,
      });
    if (held.runOver || held.ending) return yield* quiet("its run is over");
    if (step === "wind_down") return yield* windDownForCompactions(held);
    const template = yield* Effect.scoped(
      Effect.flatMap(stores.open(held.targetId), (store) =>
        briefText(store, held.targetId, "after-compaction"),
      ),
    ).pipe(Effect.orDie);
    const message = afterCompactionMessage(template, {
      session: yield* sessionStateOf(held),
      count,
      resendState,
      handOff: step === "hand_off",
      handOffAfter: handOffAfter ?? undefined,
    });
    if (message === "")
      return yield* quiet(
        resendState
          ? "nothing is held for it"
          : "its goal does not re-send state after a compaction",
      );
    // The compaction's own id: a retry of the same one is dropped by the harness.
    const messageId = derivedMessageId(
      `${held.attemptId}/compaction`,
      signal.id,
    );
    yield* held.lock.withPermit(
      Effect.gen(function* () {
        if (held.ending || held.runOver) return yield* quiet("its run is over");
        if (yield* endRecorded(held))
          return yield* quiet("its worker ended the attempt");
        // Before the send: the harness can report it taken before the send returns.
        if (step === "hand_off") held.handOffRequests.set(messageId, signal.id);
        const delivered = yield* Effect.result(
          held.harness
            .prompt(held.harnessSessionId, message, {
              _tag: "steer",
              urgency:
                signal.idle === true ? "queued" : COMPACTION_STEER_URGENCY,
              messageId,
              // In place of an earlier one its harness still holds untaken (PC-2).
              slot: COMPACTION_SLOT,
            })
            .pipe(Effect.timeout(askTimeout)),
        );
        if (delivered._tag === "Failure") {
          held.handOffRequests.delete(messageId);
          yield* Effect.logWarning(
            "a harness would not take the message after a compaction; the session carries on from its own summary",
            {
              attemptId: held.attemptId,
              compactionId: signal.id,
              detail: delivered.failure.message,
            },
          );
          return;
        }
        if (!delivered.success.delivered) {
          // Held back by its harness after a Stop of the turn (R2-3): nothing went in.
          held.handOffRequests.delete(messageId);
          return yield* quiet("its turn was stopped");
        }
        // Waited for like any steer: a turn it opens is the run's.
        held.steered = true;
        yield* Effect.logInfo(
          "a worker's session was compacted; bit sent what it must not lose",
          {
            attemptId: held.attemptId,
            compactionId: signal.id,
            trigger: signal.trigger,
            count,
            resendState,
            handOff: step === "hand_off",
          },
        );
      }),
    );
  });

  /**
   * The narration's compaction signal (PC): recorded here, in the narrator, so the record is
   * made in the order the harness reported it — and only a **new** record goes any further.
   * A compaction this process, an earlier one or a resumed stream already recorded does
   * nothing. What follows is forked off the narrator, so a message being delivered never
   * holds the stream up.
   */
  const noteCompaction = (
    targetId: string,
    attemptId: string,
    harnessSessionId: string,
    entry: HarnessNarration,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const signal = compactionOf(entry);
      if (signal === undefined) return Effect.void;
      return Effect.scoped(
        Effect.flatMap(stores.open(targetId), (store) =>
          store.recordCompaction({
            sessionId: harnessSessionId,
            compactionId: signal.id,
            trigger: signal.trigger,
            attemptId,
          }),
        ),
      ).pipe(
        Effect.flatMap((recorded) => {
          // A new compaction may have summarised the placement guide away: the session's
          // next record_observation is answered with it again (placement guide round).
          if (recorded.isNew && Option.isSome(placementGuide))
            placementGuide.value.rearm(attemptId);
          const held = supervised.get(attemptId);
          if (!recorded.isNew || held === undefined) return Effect.void;
          // Read here, in the narration's own order: a request taken after this compaction
          // was reported does not count as asked before it.
          const asked = held.handOffAsked;
          return Effect.asVoid(
            Effect.forkIn(
              afterCompaction(held, signal, recorded.count, asked).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(
                    "what bit does after a compaction ended abnormally",
                    { attemptId, compactionId: signal.id, cause },
                  ),
                ),
              ),
              serviceScope,
            ),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "a compaction could not be recorded; nothing is done about it",
            { attemptId, compactionId: signal.id, cause },
          ),
        ),
      );
    });

  /**
   * The harness took a post-compaction message that carried the hand-off request (PC fix 1,
   * n1): the attempt has now been asked — its next compaction winds it down — and its
   * compactions' rows stop owing the request, which is what its page and the read tools
   * read "asked" from. All of them (PC fix 2, R2-9): a request a later one replaced is not
   * owed either, and its id is dropped with the rest. Rows that could not be cleared are
   * logged: the run still knows.
   */
  const noteHandOffTaken = (
    targetId: string,
    attemptId: string,
    entry: HarnessNarration,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (entry.detail._tag !== "taken") return Effect.void;
      const held = supervised.get(attemptId);
      if (held === undefined) return Effect.void;
      const taken = entry.detail.messageIds.flatMap((id) => {
        const compactionId = held.handOffRequests.get(id);
        return compactionId === undefined ? [] : [compactionId];
      });
      if (taken.length === 0) return Effect.void;
      held.handOffAsked = true;
      // It has a request: the ones that one replaced are nobody's to wait for (R2-9).
      held.handOffRequests.clear();
      return Effect.scoped(
        Effect.flatMap(stores.open(targetId), (store) =>
          store.settleAttemptOwed(attemptId),
        ),
      ).pipe(
        Effect.andThen(
          Effect.logInfo("a worker's session took bit's hand-off request", {
            attemptId,
            compactionIds: taken,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "a hand-off request was taken, and that could not be recorded; the attempt's page may say it was not asked",
            { attemptId, cause },
          ),
        ),
      );
    });

  /**
   * An answer of a worker's a provider's safety filter stopped, on its row at once: the chain's
   * step reads it once the attempt has settled, and a server that dies keeps it.
   */
  const keepSafetyStop = (
    targetId: string,
    attemptId: string,
    stop: { readonly at: number; readonly words: string },
  ): Effect.Effect<void> =>
    Effect.scoped(
      Effect.flatMap(stores.open(targetId), (store) =>
        store.recordAttemptSafetyStop(attemptId, stop),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError(
          "a safety filter stopped a worker's answer, and that could not be recorded",
          { attemptId, cause },
        ),
      ),
      Effect.uninterruptible,
    );

  const narrateSession = Effect.fnUntraced(function* (
    targetId: string,
    attemptId: string,
    harnessSessionId: string,
    report: {
      narrated: TerminalOutcome | undefined;
      /** Tool calls without a result yet (slice 6d): what a force-stop leaves uncertain. */
      readonly openCalls?: Map<string, string> | undefined;
    },
    /** Whether a safety filter's stop here is one of the attempt's work: not of its summary. */
    itsWork = false,
  ) {
    const harness = yield* AgentHarness;
    // Each call's tool, by call id: a result does not always name its own (M1 below).
    const callTools = new Map<string, string>();
    // Each sub-agent's tool calls so far, by its call id (fix 2, M1).
    const subagentCalls = new Map<string, number>();
    const outcome = yield* Effect.result(
      Stream.runForEach(harness.sessionEvents(harnessSessionId), (entry) =>
        Effect.andThen(
          Effect.andThen(
            Effect.andThen(
              Effect.andThen(
                noteTaken(attemptId, entry),
                noteHandOffTaken(targetId, attemptId, entry),
              ),
              noteCompaction(targetId, attemptId, harnessSessionId, entry),
            ),
            watchForWorkerEnd(attemptId, entry, callTools, subagentCalls),
          ),
          Effect.andThen(
            narratesOnSharedBus(entry)
              ? narrations.publish({
                  targetId,
                  subject: { _tag: "attempt", attemptId },
                  harnessSessionId,
                  entry: endCutMarker(attemptId, entry),
                })
              : Effect.void,
            Effect.suspend(() => {
              if (entry.outcome !== undefined) report.narrated = entry.outcome;
              const stopped =
                itsWork && entry.safetyStop !== undefined
                  ? keepSafetyStop(targetId, attemptId, {
                      at: entry.at,
                      words: entry.safetyStop,
                    })
                  : Effect.void;
              let callsMoved = false;
              // Frozen once the server starts closing or a force-stop began (bug-forge B fix 1,
              // live): what was in flight then stays uncertain, even when the harness then
              // reports the call it aborted as returned — Pi does, as its process is ended.
              const frozen =
                closing || supervised.get(attemptId)?.forceStopping === true;
              if (report.openCalls !== undefined && !frozen) {
                if (entry.detail._tag === "toolCall") {
                  report.openCalls.set(
                    entry.detail.callId,
                    `${entry.detail.tool === undefined ? "tool" : shownToolName(entry.detail.tool)}: ${toolInputLine(entry.detail.input, 300)}`,
                  );
                  callsMoved = true;
                } else if (entry.detail._tag === "toolResult")
                  callsMoved = report.openCalls.delete(entry.detail.callId);
              }
              // While it winds down its open calls are kept on its row (bug-forge B fix 1,
              // M1): a server stop that cuts it off still names what was in flight.
              const kept =
                callsMoved &&
                report.openCalls !== undefined &&
                supervised.get(attemptId)?.windingDown !== undefined
                  ? keepOpenCalls(targetId, attemptId, report.openCalls)
                  : Effect.void;
              return Effect.andThen(
                Effect.andThen(stopped, kept),
                entry.detail._tag === "toolCall"
                  ? activity.toolCall(
                      attemptId,
                      // Its bare name, on Claude Code and Pi alike (goal port D1).
                      `${entry.detail.tool === undefined ? "tool" : shownToolName(entry.detail.tool)}: ${toolInputLine(entry.detail.input, 160)}`,
                    )
                  : Effect.void,
              );
            }),
          ),
        ),
      ),
    );
    if (outcome._tag === "Failure") {
      yield* Effect.logWarning(
        "a run's narration stream ended; this says nothing about the session and the run is still settled from the harness's own answer",
        {
          attemptId,
          harnessSessionId,
          detail: outcome.failure.message,
        },
      );
    }
  });

  /**
   * Settles one attempt from the harness's own answer, and revokes its authority.
   *
   * Asks the harness, bounded by {@link askTimeout}, then writes the status
   * {@link settlementFor} decides. A settlement that cannot be written is left for the
   * startup sweep, and the grant is revoked either way.
   */
  const settle = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    input: {
      readonly attemptId: string;
      readonly targetId: string;
      readonly harnessSessionId: string;
      readonly end: SupervisionEnd;
      readonly narrated: TerminalOutcome | undefined;
      /**
       * A planner round stopped it (slice 6c, goal port B1): `interrupted`, first-hand,
       * whatever the session's last turn says — on Claude Code the stop message's Send now
       * ends the running turn itself, and the turn the harness then reports on is the stop
       * message's, not the work's.
       */
      readonly stoppedByPlanner?: boolean | undefined;
      /**
       * Its goal's wind-down asked it to wrap up (slice 6d), and how its run then ended
       * (bug-forge B fix 1, M1). One that answered, was force-stopped or was stopped settles
       * `interrupted`, first-hand — the turn the harness last reports on is the wind-down
       * request's, not the work's. One the server's stop cut off, or whose session was lost,
       * settles as any run would, and what it had in flight is an uncertain outcome.
       */
      readonly windDown?:
        | {
            readonly end: WindDownEnd;
            /** Its tool calls without a result when it ended. */
            readonly openCalls: readonly string[];
          }
        | undefined;
    },
  ) {
    const harness = yield* AgentHarness;
    const asked = yield* Effect.result(
      Effect.timeout(harness.sessionStatus(input.harnessSessionId), askTimeout),
    );
    const harnessSaid =
      asked._tag === "Success" ? asked.success.outcome : undefined;
    const ranItsCourse =
      input.windDown !== undefined &&
      (input.windDown.end === "answered" ||
        input.windDown.end === "force_stopped" ||
        input.windDown.end === "stopped");
    /*
     * Its worker ended it with end_attempt (bug-forge C3 fix 1, M1), outside a wind-down:
     * `succeeded`, first-hand — the end is durable, and whatever the harness says now is about
     * the turn bit cut after it (`interrupted`) or the tail the worker ran on, not the work.
     * A wind-down's end keeps the wind-down's own settlement, which its chain step reads.
     */
    const ownEnd =
      input.windDown === undefined &&
      (yield* store.loadAttempt(input.attemptId, input.targetId).pipe(
        Effect.map((row) => row !== undefined && row.end_at !== null),
        Effect.orElseSucceed(() => false),
      ));
    const status: AttemptTerminalStatus = ownEnd
      ? "succeeded"
      : (input.stoppedByPlanner === true && input.end._tag === "stopped") ||
          ranItsCourse
        ? "interrupted"
        : settlementFor({
            end: input.end,
            narrated: input.narrated,
            harness: harnessSaid,
          });

    // How its wind-down ended, before the settlement: the chain step and the views read it.
    // A run cut off leaves every call it had in flight uncertain; one that ran its course
    // left none (a force-stop wrote its own already).
    if (input.windDown !== undefined)
      yield* store
        .recordAttemptWindDownEnd({
          attemptId: input.attemptId,
          end: input.windDown.end,
          uncertainCalls: ranItsCourse
            ? null
            : callLines(input.windDown.openCalls),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "how a wound-down attempt's run ended could not be recorded; it reads as cut off by the server",
              { attemptId: input.attemptId, cause },
            ),
          ),
        );

    const settlement = yield* Effect.result(
      store.settleAttempt(input.attemptId, status),
    );
    const grants = yield* credentials.revokeAttempt(input.attemptId);

    if (settlement._tag === "Failure") {
      yield* Effect.logError(
        "a run could not be settled; its row is left for the startup sweep to reconcile",
        {
          attemptId: input.attemptId,
          wanted: status,
          detail: settlement.failure.message,
          cause: settlement.failure,
        },
      );
    }
    yield* Effect.logInfo("a run settled", {
      attemptId: input.attemptId,
      harnessSessionId: input.harnessSessionId,
      end: renderEnd(input.end),
      harnessSaid: harnessSaid ?? "nothing definite",
      narrationSaid: input.narrated ?? "nothing definite",
      endedByWorker: ownEnd,
      status,
      changed:
        settlement._tag === "Success" ? settlement.success.changed : "unknown",
      grantsRevoked: grants,
    });
    return { status, grants };
  });

  /* ── Ending sessions properly (goal-loop slice 5a) ─────────────────────── */

  /**
   * Ends one attempt's session, so that nothing of it runs on: the opening this process
   * holds is ended through its own `SessionRef`; a session this process does not hold (a
   * restart) is interrupted and ended by id, which Claude Code and Pi answer with nothing to
   * do (no process of it runs here). Never fails: what it managed is logged.
   */
  const endAttemptSession = Effect.fnUntraced(function* (row: {
    readonly id: string;
    readonly harness_session_id: string | null;
    readonly harness_instance_id: string | null;
  }) {
    const held = sessionRefs.get(row.id);
    if (held !== undefined) {
      sessionRefs.delete(row.id);
      // An exit, not a result: an end that dies is as unfinished as one that failed.
      const ended = yield* Effect.exit(
        Effect.timeout(held.harness.endSession(held.ref), askTimeout),
      );
      if (ended._tag === "Failure") {
        yield* Effect.logWarning(
          "a worker session could not be ended; its authority is revoked either way, and its process is stopped by force",
          { attemptId: row.id, detail: String(ended.cause) },
        );
        /*
         * The end failed or ran out of time, so its process may still be running (goal
         * port slice F, P8 review F2). It is killed outright — Pi's scope, Claude Code's CLI
         * group — and waited for, bounded, and what became of it is logged.
         */
        const forced = yield* Effect.result(
          Effect.timeout(
            held.harness.forceEnd?.(held.ref) ??
              Effect.succeed("survived" as const),
            askTimeout,
          ),
        );
        const outcome = forced._tag === "Success" ? forced.success : "survived";
        if (outcome === "survived") {
          yield* Effect.logError(
            "a worker session's process could not be confirmed gone after SIGKILL; it may still be running in its attempt's folder",
            { attemptId: row.id },
          );
        } else {
          yield* Effect.logInfo(
            "a worker session that would not end was stopped by force",
            { attemptId: row.id, outcome },
          );
        }
      }
      return;
    }
    if (row.harness_session_id === null) return;
    /*
     * Its session is another attempt's now (bug-forge C4): Resume reopened it under the same id
     * for an attempt this process holds. Asking the harness to interrupt or end "the session
     * with this id" would reach that attempt's turn, so nothing is asked.
     */
    if (
      sessionHeldByAnother(
        row.id,
        row.harness_session_id,
        [...sessionRefs].map(([attemptId, held]) => ({
          attemptId,
          sessionId: held.ref.id,
        })),
        [...supervised.values()].map((held) => ({
          attemptId: held.attemptId,
          sessionId: held.harnessSessionId,
        })),
      )
    )
      return;
    const resolved = yield* Effect.result(
      resolver.resolve(row.harness_instance_id ?? undefined),
    );
    if (
      resolved._tag === "Failure" ||
      (row.harness_instance_id !== null &&
        resolved.success.instance.instanceId !== row.harness_instance_id)
    ) {
      return;
    }
    const harness = resolved.success.harness;
    yield* Effect.result(
      Effect.timeout(
        harness.interruptSession(row.harness_session_id),
        askTimeout,
      ),
    );
    yield* Effect.result(
      Effect.timeout(
        harness.endSession({ id: row.harness_session_id }),
        askTimeout,
      ),
    );
  });

  /**
   * Ends every worker session of an intent and revokes every credential of its attempts:
   * what reaching an outcome does (goal-loop slice 5a). A running attempt is left to its own
   * supervisor — an outcome is only reached once its chain's last attempt has settled.
   */
  const endIntentSessions = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intentId: string,
  ) {
    const attempts = yield* Effect.orElseSucceed(
      store.attemptsForIntent(intentId),
      () => [] as readonly AttemptRow[],
    );
    for (const attempt of attempts) {
      if (attempt.status === "running") continue;
      yield* endAttemptSession(attempt);
      yield* credentials.revokeAttempt(attempt.id);
    }
  });

  /* ── The handoff (goal-loop slice 5a) ─────────────────────────────────── */

  /**
   * Asks the finishing worker, in its own session, for a handoff summary with the
   * "Handoff summary request" brief, and answers what became of it. Never fails: a session
   * that is gone, a refusal or a timeout is a `missing` summary with its reason, and the
   * next worker reads the attempt itself.
   */
  const requestSummary = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    targetId: string,
    attempt: AttemptRow,
    attemptNumber: number,
    stopRequested: () => boolean = () => false,
  ): Effect.fn.Return<HandoffRecord> {
    const held = sessionRefs.get(attempt.id);
    const sessionId = attempt.harness_session_id;
    if (held === undefined || sessionId === null) {
      return {
        state: "missing",
        summary: null,
        reason:
          attempt.parked_at !== null
            ? "its session was ended when it was parked on its report, so no summary could be asked"
            : "its session is no longer open here: the server restarted after the attempt ended",
      };
    }
    const template = {
      success: yield* briefText(store, targetId, "handoff-summary-request"),
    };
    const prompted = yield* Effect.result(
      Effect.timeout(
        held.harness.prompt(
          sessionId,
          summaryRequestMessage(template.success, { attemptNumber }),
          {
            _tag: "steer",
            urgency: "queued",
            messageId: derivedMessageId(`${attempt.id}/handoff`, "summary"),
          },
        ),
        askTimeout,
      ),
    );
    if (prompted._tag === "Failure") {
      return {
        state: "missing",
        summary: null,
        reason: `the harness refused the summary request: ${prompted.failure.message}`,
      };
    }
    // The summary turn is narrated like the attempt's own (fix 1, H1): it is watched, not
    // run in the dark.
    const narrator = yield* Effect.forkChild(
      narrateSession(attempt.target_id, attempt.id, sessionId, {
        narrated: undefined,
      }).pipe(Effect.provideService(AgentHarness, held.harness)),
    );
    // Watched for the operator's stop as well (fix 2, L-2): a Stop never waits out a summary,
    // even where this step runs to its end.
    const stopped = Effect.gen(function* () {
      while (!stopRequested()) yield* Effect.sleep("100 millis");
      return "stopped" as const;
    });
    const waited = yield* Effect.result(
      Effect.raceFirst(
        Effect.timeout(held.harness.waitForIdle(sessionId), summaryTimeout),
        stopped,
      ),
    ).pipe(Effect.ensuring(Fiber.interrupt(narrator)));
    if (waited._tag === "Success" && waited.success === "stopped") {
      yield* Effect.result(
        Effect.timeout(held.harness.interruptSession(sessionId), askTimeout),
      );
      return {
        state: "missing",
        summary: null,
        reason: "stopped by the operator while it wrote it",
      };
    }
    if (waited._tag === "Failure") {
      yield* Effect.result(
        Effect.timeout(held.harness.interruptSession(sessionId), askTimeout),
      );
      return {
        state: "missing",
        summary: null,
        reason:
          waited.failure._tag === "TimeoutError"
            ? "the worker did not write it in time"
            : `the wait for it lost its answer: ${waited.failure.message}`,
      };
    }
    const read = yield* Effect.result(
      Effect.timeout(held.harness.messages(sessionId), askTimeout),
    );
    if (read._tag === "Failure") {
      return {
        state: "missing",
        summary: null,
        reason: `its session could not be read back: ${read.failure.message}`,
      };
    }
    const summary = summaryAfterRequest(read.success);
    return summary === ""
      ? {
          state: "missing",
          summary: null,
          reason: "the worker answered the request with nothing",
        }
      : { state: "stored", summary, reason: null };
  });

  /** An attempt's last requests, read from its transcript; empty when it cannot be read. */
  const lastRequestsFor = Effect.fnUntraced(function* (attempt: AttemptRow) {
    const entries = yield* readMessages(attempt);
    return entries === undefined ? "" : lastRequestsOf(entries);
  });

  /** An attempt's messages from its harness, or `undefined` when they cannot be read. */
  const readMessages = Effect.fnUntraced(function* (attempt: {
    readonly id: string;
    readonly harness_session_id: string | null;
    readonly harness_instance_id: string | null;
    /** The attempt whose session it reopened (bug-forge C4): only its own part is read. */
    readonly continues_attempt_id?: string | null | undefined;
    /** Its row's start and end: what tells its part in a read a compaction cut (C4 fix 1). */
    readonly started_at?: number | undefined;
    readonly ended_at?: number | null | undefined;
  }) {
    const sessionId = attempt.harness_session_id;
    if (sessionId === null) return undefined;
    const held = sessionRefs.get(attempt.id);
    const harness =
      held?.harness ??
      (yield* Effect.result(
        resolver.resolve(attempt.harness_instance_id ?? undefined),
      ).pipe(
        Effect.map((resolved) =>
          resolved._tag === "Success" ? resolved.success.harness : undefined,
        ),
      ));
    if (harness === undefined) return undefined;
    const read = yield* Effect.result(
      Effect.timeout(
        // The whole session: a compaction must not drop where each part begins (C4 fix 1).
        harness.messages(sessionId, { wholeSession: true }),
        askTimeout,
      ),
    );
    // One session may hold several attempts' turns (bug-forge C4): this attempt's part only.
    return read._tag === "Success"
      ? attemptPart(read.success, {
          id: attempt.id,
          continues: attempt.continues_attempt_id != null,
          startedAt: attempt.started_at,
          endedAt: attempt.ended_at,
        }).entries
      : undefined;
  });

  /**
   * Which attempt of a reopened session's lineage the worker last worked as (bug-forge C4 fix
   * 1, L2): the newest that had a turn in the session — the one that opened it, or one whose
   * resume message is in it. A crash between an attempt's row and its session leaves an
   * attempt that never had one; naming it would tell the worker it was an attempt it never
   * was. A session that cannot be read keeps the newest.
   */
  const lastWorkedAs = Effect.fnUntraced(function* (
    harness: AgentHarness["Service"],
    sessionId: string,
    lineage: readonly { readonly row: AttemptRow; readonly number: number }[],
  ) {
    const newest = lineage[0];
    if (newest === undefined) return undefined;
    if (newest.row.continues_attempt_id === null) return newest;
    const read = yield* Effect.result(
      Effect.timeout(
        harness.messages(sessionId, { wholeSession: true }),
        askTimeout,
      ),
    );
    if (read._tag === "Failure") return newest;
    const marked = new Set(
      sessionMarks(read.success).map((mark) => mark.attemptId),
    );
    return (
      lineage.find(
        (each) =>
          each.row.continues_attempt_id === null || marked.has(each.row.id),
      ) ?? newest
    );
  });

  /** What the next worker's brief says about the attempt before it. */
  const handoffFrom = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    attempt: AttemptRow,
  ) {
    const attempts = yield* Effect.orElseSucceed(
      store.attemptsForIntent(intent.intentId),
      () => [] as readonly AttemptRow[],
    );
    const number =
      attempts.findIndex((candidate) => candidate.id === attempt.id) + 1;
    const outcomes = yield* Effect.orElseSucceed(
      store.attemptOutcomes(attempt.id),
      () => [] as readonly string[],
    );
    // Who submitted the intent's reports (F6c fix 1, L4): an attempt that submitted one, and
    // gave no verdict, is not told to the next worker as one that "ended negative".
    const reportsBy = yield* Effect.orElseSucceed(
      Effect.map(store.reportsOfIntent(intent.intentId), (reports) =>
        reports.map((report) => report.attemptId),
      ),
      () => [] as readonly string[],
    );
    const lastRequests = yield* lastRequestsFor(attempt);
    // What was dismissed of this attempt after it had been recorded (findings loop F4): one
    // line each for the next worker, after the summary it is handed.
    const dismissed = yield* Effect.orElseSucceed(
      store.lateDismissalsOf(attempt.id),
      () => [],
    );
    /*
     * Observations its worker's own result check contests (F5 review 1, L8 / M3): the
     * next worker is told which, and why. Its **session's**, since the mark follows the
     * session (F5 review 2, L5): an attempt that reopened a session after a pause hands
     * on the same worker's work, the earlier attempt's observations with it. A field of
     * its own (L4): it used to be appended to the summary's note, and a handoff file that
     * leaves the summary out dropped it.
     */
    const contested = contestedLines({
      attemptId: attempt.id,
      intentAttempts: attempts,
      observations: yield* Effect.orElseSucceed(
        store.observationsForIntent(intent.intentId),
        () => [] as readonly Observation[],
      ),
      scope: "session",
      self: `attempt ${String(number === 0 ? attempts.length : number)}`,
    });
    // A report of its worker that was sent back is not said here any more (findings loop
    // F6c): the verdict bit owes on it reaches the next worker in its first message, in
    // full ({@link verdictsOwed}), whether or not it is handed anything else.
    const refused = refusedWorkerOf(attempt);
    const notes = [
      ...dismissed.map((each) => lateDismissalLine(each)),
      // What its model declined (round workerfb1), beside what it says it did.
      ...(refused === null ? [] : [refusalLine(refused)]),
    ];
    const dismissedNote = notes.length === 0 ? undefined : notes.join("\n");
    const ownSummary =
      attempt.stopped_by === "planner" && attempt.stop_message !== null
        ? plannerStopNote(attempt.stop_reason, attempt.stop_message)
        : (attempt.handoff_summary ?? undefined);
    return {
      attemptId: attempt.id,
      attemptNumber: number === 0 ? attempts.length : number,
      folder: attempt.folder,
      worker: attempt.chain_index === null ? null : attempt.chain_index + 1,
      outcome: handoffOutcomeOf(attempt, outcomes, reportsBy),
      // A planner's stop (slice 6c): its message to the stopped worker is the next one's
      // handoff note, in place of a summary nobody asked for.
      summary: ownSummary,
      // Said after the summary, or after why there is none (findings loop F4).
      dismissed: dismissedNote,
      // Said inside the intent's text, which no handoff file can leave out (L4).
      contested:
        contested.length === 0
          ? undefined
          : contested.map((line) => `- ${line}`).join("\n"),
      summaryMissing:
        attempt.stopped_by === "planner" && attempt.stop_message !== null
          ? undefined
          : attempt.handoff_summary === null
            ? (attempt.handoff_reason ?? "none was written")
            : undefined,
      lastRequests,
      woundDown: attempt.wind_down_at !== null,
      // The server's stop cut its wind-down off (bug-forge B fix 1, M1): the resumed worker
      // is told so, and to read it, not that it wrapped up.
      cutOff:
        attempt.wind_down_at !== null &&
        windDownCutOff(windDownEndOfRow(attempt)),
    } satisfies HandoffSource;
  });

  /**
   * A start that failed after it was forked (fix 2, M-1): an attempt row it wrote is settled
   * `failed` with why it could not start, its grants revoked — never left `running` for
   * nothing to supervise. Runs before the start is answered, so the caller (the operator, or
   * the chain) reads a settled row.
   */
  const abandonUnstarted = (
    input: Dispatch,
    ids: { readonly intentId: string; readonly attemptId: string },
    end: {
      /** `failed` for a refusal or a defect, `interrupted` for a stop (fix 3, F1). */
      readonly status: "failed" | "interrupted";
      /** Why it never ran, as its row and its history say it. */
      readonly why: string;
      readonly reason: string;
      /**
       * The start's failure, for the error reporter (er fix 1, M3): a harness's refusal
       * or a defect. Absent for a stop, and for a refusal of bit's own the caller is told.
       */
      readonly cause?: Cause.Cause<unknown> | undefined;
      /** The instance the start was on, for the report's tags. */
      readonly instance: string;
    },
    /** Gives the intent's claim back (fix 3, F2), before a Stop on it is answered. */
    releaseClaim: Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      /*
       * In two halves (5a review 4, L3). First what a Stop on this start is answered after:
       * the credential revoked, the row settled with the operator's reason, and the claim
       * given back. Then the slow tidy-up — ending the session (10 s per harness ask) — in
       * this same fiber, which is the run's supervised one in the process's fiber map: it
       * always completes, and a failure is logged, never thrown.
       */
      const grants = yield* credentials
        .revokeAttempt(ids.attemptId)
        .pipe(Effect.orElseSucceed(() => 0));
      const row = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* stores.open(input.targetId);
          const row = yield* store.loadAttempt(ids.attemptId, input.targetId);
          if (row === undefined) {
            sessionRefs.delete(ids.attemptId);
            return undefined;
          }
          if (row.status === "running") {
            // The operator's own stop, with their reason (L1). A start stopped because the
            // worker before it was stopped is not one the operator stopped (nit 2): its
            // line says why instead.
            const stopped = startStops.get(ids.attemptId);
            if (end.status === "interrupted" && stopped?.by !== "chain")
              yield* store.recordAttemptStop(
                ids.attemptId,
                stopped?.by === "operator" ? stopped.reason : null,
              );
            yield* store.settleAttempt(ids.attemptId, end.status);
          }
          yield* store.recordStartRefusal(ids.attemptId, end.why);
          return row;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logError(
              "a start that never ran could not be settled; the startup sweep settles its row",
              { attemptId: ids.attemptId, cause },
            ),
            undefined,
          ),
        ),
      );
      remember(ids.attemptId, {
        status: end.status,
        grants: typeof grants === "number" ? grants : 0,
      });
      // The claim reads the operator's stop, if any, to pause the intent (goal port D1).
      yield* releaseClaim;
      startStops.delete(ids.attemptId);
      // A Stop on this start is answered now: settled, revoked, the claim back (L3).
      const waiting = stopAnswers.get(ids.attemptId);
      if (waiting !== undefined) yield* Deferred.succeed(waiting, undefined);

      // A session it may already have opened is ended: nothing was prompted into it.
      if (row !== undefined)
        yield* endAttemptSession(row).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              "a start that never ran could not end its session; its credential is revoked",
              { attemptId: ids.attemptId, cause },
            ),
          ),
        );
      yield* logRefusedOpen(
        "a run could not start",
        { attemptId: ids.attemptId, reason: end.reason, detail: end.why },
        end.instance,
        end.cause,
      );
    });

  /**
   * What a start's exit that is not a success means (fix 3, F1): a typed refusal, the
   * operator's stop (an interrupt; the server's own when it is closing), or a defect.
   */
  const unstartedEnd = (
    cause: Cause.Cause<unknown>,
    attemptId: string,
  ): {
    readonly status: "failed" | "interrupted";
    readonly why: string;
    readonly refusal: RunRefused;
  } => {
    if (Cause.hasInterruptsOnly(cause)) {
      const stopped = startStops.get(attemptId);
      const why = closing
        ? "the server stopped while it started"
        : stopped?.by === "chain"
          ? stopped.why
          : "stopped by the operator while it started";
      return {
        status: "interrupted",
        why,
        refusal: new RunRefused({
          reason: closing ? "store_unavailable" : "stopped",
          detail: `${why}; nothing was prompted`,
        }),
      };
    }
    const failure = Cause.findErrorOption(cause);
    if (Option.isSome(failure) && !Cause.hasDies(cause)) {
      const refusal = refuse(failure.value as never);
      return { status: "failed", why: refusal.detail, refusal };
    }
    const defect = oneLine(String(Cause.squash(cause)), 400);
    return {
      status: "failed",
      why: `a defect while it started: ${defect}`,
      refusal: new RunRefused({
        reason: "store_unavailable",
        detail: `the start failed on a defect (${defect}); nothing was prompted`,
      }),
    };
  };

  /* ── Supervising one run ──────────────────────────────────────────────── */

  const supervise = (
    input: Dispatch,
    ids: {
      readonly goalId: string;
      readonly intentId: string;
      readonly attemptId: string;
      readonly workerId: string;
    },
    gate: Deferred.Deferred<RunStarted, RunRefused>,
    resolved: ResolvedHarness,
    /**
     * Gives the intent's claim back for a start that does not succeed (fix 3, F2): the
     * caller's, since it knows whether the claim returns to the chain or to open. Run before
     * the start is answered, so nothing can claim the intent between the two.
     */
    releaseClaim: Effect.Effect<void>,
  ) => {
    // Overwritten below as the run progresses. Its initial value is the one a finalizer sees
    // if the fiber is interrupted before anything else is known: the stop path.
    let ending: SupervisionEnd = { _tag: "stopped" };
    // Whether the start was answered: only a run that started drives its chain on. A
    // refused start's claim is the caller's to settle (`begin`).
    let started = false;
    // Whether the chain step began in this fiber's main flow (see below).
    let chained = false;
    // Why a start that was supervised but never prompted ended, for its answer. (Its place
    // in `startingRuns` was taken by `begin`, with its place under the target's cap.)
    let startRefusal: RunRefused | undefined;
    return Effect.scoped(
      Effect.gen(function* () {
        /*
         * Every exit of the start half that is not a success — a typed refusal, the
         * operator's stop (an interrupt), a defect — runs the same cleanup, uninterruptibly,
         * before the start is answered (fix 3, F1): the grants are revoked, a session it
         * opened is ended, its row is settled, and the claim goes back.
         */
        const opened = yield* Effect.result(
          startHalf(input, ids).pipe(
            Effect.onExit((exit) => {
              if (exit._tag === "Success") return Effect.void;
              const end = unstartedEnd(exit.cause, ids.attemptId);
              return Effect.gen(function* () {
                yield* abandonUnstarted(
                  input,
                  ids,
                  {
                    status: end.status,
                    why: end.why,
                    reason: end.refusal.reason,
                    cause: reportedStartFailure(exit.cause),
                    instance: resolved.instance.instanceId,
                  },
                  releaseClaim,
                );
                // Its place under the target's cap goes back before it is answered (goal
                // port W1): a Run made the moment "stopped" goes out finds the room.
                yield* giveBackStartPlace(
                  input,
                  ids,
                  end.status === "interrupted",
                );
                yield* Deferred.fail(gate, end.refusal);
              });
            }),
          ),
        );
        if (opened._tag === "Failure") return;

        const { store, harnessSessionId, provenance } = opened.success;
        const startedAt = Date.now();

        const report: {
          narrated: TerminalOutcome | undefined;
          readonly openCalls: Map<string, string>;
        } = {
          narrated: undefined,
          openCalls: new Map(),
        };

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            // From here no grace of this run asks its harness anything (C4, L1).
            const over = supervised.get(ids.attemptId);
            if (over !== undefined) over.runOver = true;
            // A run that started keeps its entry here — its place under the target's cap —
            // and its activity until its chain step has taken the handoff summary and ended
            // the session (fix 1, H1): released at the very end of this fiber, below. One
            // that never started gives its entry and activity back now.
            if (!started) {
              supervised.delete(ids.attemptId);
              untaken.delete(ids.attemptId);
              yield* activity.end(ids.attemptId);
            }
            if (ending._tag === "stopped") {
              const harness = yield* AgentHarness;
              const interrupted = yield* Effect.result(
                Effect.timeout(
                  harness.interruptSession(harnessSessionId),
                  askTimeout,
                ),
              );
              yield* Effect.logInfo(
                "asked the harness to interrupt a session",
                {
                  attemptId: ids.attemptId,
                  harnessSessionId,
                  harnessInterrupted:
                    interrupted._tag === "Success"
                      ? interrupted.success
                      : `could not ask: ${interrupted.failure.message}`,
                },
              );
            }
            const settled = yield* settle(store, {
              attemptId: ids.attemptId,
              targetId: input.targetId,
              harnessSessionId,
              end: ending,
              narrated: report.narrated,
              stoppedByPlanner:
                supervised.get(ids.attemptId)?.plannerStopping === true,
              windDown: windDownEndOf(
                supervised.get(ids.attemptId),
                ending,
                report.openCalls,
              ),
            });
            remember(ids.attemptId, settled);
            const waitingStop = settledAnswers.get(ids.attemptId);
            if (waitingStop !== undefined)
              yield* Deferred.succeed(waitingStop, settled.status);
            // Whoever waits on this attempt running hears it settled (slice 6a fix 1: a
            // critical action about it is withdrawn at once).
            if (Option.isSome(settlementsHub))
              yield* PubSub.publish(settlementsHub.value.published, {
                targetId: input.targetId,
                attemptId: ids.attemptId,
                status: settled.status,
              });
            if (!started) {
              /*
               * Supervised but never answered as started (fix 3, F1): a refused prompt, or
               * a stop in the moment before or during it.
               *
               * A stop is recorded as the start refusal it is (goal port P6, P5 review F5):
               * the run was answered "stopped while it started", so the attempt reads as
               * one that could not start — no transcript to open, not counted as a worker
               * that ran — like a start stopped before its session opened.
               *
               * The session it opened is ended first (goal port P5, live): on Pi the
               * opening prompt is what starts the Pi process, in a scope of its own, and on
               * Claude Code it starts the CLI — a stop that landed while it was being taken
               * left that process running with nothing to end it until the intent reached
               * an outcome. Then the claim goes back, then the start is answered.
               */
              if (ending._tag === "stopped") {
                const stopped = startStops.get(ids.attemptId);
                yield* store
                  .recordStartRefusal(
                    ids.attemptId,
                    closing
                      ? "the server stopped while it started"
                      : stopped?.by === "chain"
                        ? stopped.why
                        : "stopped by the operator while it started",
                  )
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "a start stopped during its opening prompt could not be recorded as one; it reads as an attempt that ran",
                        { attemptId: ids.attemptId, cause },
                      ),
                    ),
                  );
              }
              yield* endAttemptSession({
                id: ids.attemptId,
                harness_session_id: harnessSessionId,
                harness_instance_id: resolved.instance.instanceId,
              });
              yield* releaseClaim;
              // Its place goes back before it is answered (goal port W1), as above.
              yield* giveBackStartPlace(input, ids, ending._tag === "stopped");
              yield* Deferred.fail(
                gate,
                startRefusal ??
                  new RunRefused({
                    reason: closing ? "store_unavailable" : "stopped",
                    detail: closing
                      ? "the server stopped while it started"
                      : "stopped by the operator while it started",
                  }),
              );
            }
            if (settled.status === "failed") {
              const entries = yield* readMessages({
                id: ids.attemptId,
                harness_session_id: harnessSessionId,
                harness_instance_id: resolved.instance.instanceId,
                continues_attempt_id: input.reopen?.fromAttemptId ?? null,
              });
              yield* Effect.ignore(
                store.recordAttemptFailure(
                  ids.attemptId,
                  failureOf(entries) ??
                    `the harness reported the attempt failed (${renderEnd(ending)})`,
                ),
              );
            }
          }).pipe(
            // A finalizer cut short by a defect still ends the session of a start that never
            // ran (goal port P7, P6 review N1): a stopped CLI or Pi process must not outlive
            // its attempt. A session the finalizer already ended has left `sessionRefs`, and
            // is not asked twice; an end that dies too is logged (goal port P8, P7 review L3).
            Effect.ensuring(
              Effect.suspend(() =>
                started || !sessionRefs.has(ids.attemptId)
                  ? Effect.void
                  : endAttemptSession({
                      id: ids.attemptId,
                      harness_session_id: harnessSessionId,
                      harness_instance_id: resolved.instance.instanceId,
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logError(
                          "ending a stopped start's session died; its process may still run",
                          { attemptId: ids.attemptId, cause },
                        ),
                      ),
                    ),
              ),
            ),
          ),
        );

        const started_: RunStarted = {
          attemptId: ids.attemptId,
          targetId: input.targetId,
          intentId: ids.intentId,
          goalId: ids.goalId,
          harnessSessionId,
          instanceId: resolved.instance.instanceId,
          providerId: provenance.providerId,
          modelId: provenance.modelId,
          startedAt,
          instanceFallback: input.fallback,
        };
        const entry: Supervised = {
          attemptId: ids.attemptId,
          targetId: input.targetId,
          intentId: ids.intentId,
          harnessSessionId,
          startedAt,
          workspace: input.workspace,
          title: input.title,
          goalId: ids.goalId,
          harness: resolved.harness,
          lock: Semaphore.makeUnsafe(1),
          ending: false,
          steered: false,
          handoffStopped: false,
          beingRead: false,
          stopRequested: false,
          plannerStopping: false,
          started: false,
          windingDown: undefined,
          forceStopping: false,
          openCalls: report.openCalls,
          workerEnded: undefined,
          endAt: undefined,
          endCutAt: undefined,
          runOver: false,
          stateBase: input.stateBase,
          handOffRequests: new Map(),
          handOffAsked: false,
          constraintsTold: undefined,
          factsTold: undefined,
          permissionsTold: undefined,
          permissionsSent: input.permissionsSent,
        };
        supervised.set(ids.attemptId, entry);
        yield* activity.begin({
          attemptId: ids.attemptId,
          targetId: input.targetId,
          goalId: ids.goalId,
          intentId: ids.intentId,
          startedAt,
        });
        const narrator = yield* Effect.forkChild(
          narrateSession(
            input.targetId,
            ids.attemptId,
            harnessSessionId,
            report,
            true,
          ),
        );

        const harness = yield* AgentHarness;
        const prompted = yield* Effect.result(
          harness.prompt(harnessSessionId, input.task),
        );
        if (prompted._tag === "Failure") {
          // Settled by the finalizer as before: `uncertain`, since a prompt lost in transport
          // may have reached the harness; the entry and the claim go back there
          // too, before the start is answered.
          ending = { _tag: "startFailed" };
          startRefusal = refuse(prompted.failure);
          // The harness refused its opening message — on Pi, a missing or expired key
          // refuses here — and is reported with it (er fix 1, M3).
          yield* logRefusedOpen(
            "a run's session would not take its opening message",
            {
              attemptId: ids.attemptId,
              detail: prompted.failure.message,
            },
            resolved.instance.instanceId,
            prompted.failure,
          );
          return;
        }

        // Its opening prompt is in: from here a wind-down asks rather than stops it, and a
        // constraint notice is told. A change since the dispatch read its list was told to
        // nobody: it is caught up first, under the lock a notice takes (ST3c, L1).
        yield* entry.lock.withPermit(
          Effect.gen(function* () {
            entry.started = true;
            yield* catchUpConstraints(entry, input.constraintsSent);
            yield* catchUpFacts(entry, input.factsSent);
            yield* catchUpPermissions(entry);
          }),
        );
        // The verdicts its opening carried have reached a worker (findings loop F6c): the
        // wakes are delivered — to the session bit reopened, or to a fresh worker. A mark
        // that fails leaves them owed, and the worker is told again rather than never.
        if (input.verdictsTold !== undefined)
          yield* store
            .markWakesDelivered(input.verdictsTold, {
              attemptId: ids.attemptId,
              by: input.reopen === undefined ? "fresh" : "wake",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "a delivered verdict could not be marked delivered; its worker may be told it again",
                  { attemptId: ids.attemptId, cause },
                ),
              ),
            );
        // Whether its one end_attempt reminder went out (bug-forge C3).
        let reminded = false;
        yield* Deferred.succeed(gate, started_);
        started = true;

        /*
         * Wait until the session has done everything it was given — and once more for a
         * steer the main agent delivered after that wait began (goal-loop slice 5a). The
         * decision to stop waiting is taken under the attempt's lock, which a steer holds
         * while it is delivered: either the steer lands first and is waited for, or it finds
         * the run ending and is refused. A steer never starts a turn nobody waits for.
         */
        for (;;) {
          const waited = yield* Effect.result(
            harness.waitForIdle(harnessSessionId),
          );
          if (waited._tag === "Failure") {
            yield* entry.lock.withPermit(
              Effect.sync(() => {
                entry.ending = true;
              }),
            );
            ending = { _tag: "waitFailed", detail: waited.failure.message };
            break;
          }
          const again = yield* entry.lock.withPermit(
            Effect.gen(function* () {
              // A planner's stop holds this lock while its message goes in and its record is
              // written, then interrupts this fiber (slice 6c, goal port B1). On Claude Code
              // that message is a Send now, which itself ends the running turn: the turn's
              // end is the stop's, so the run waits for the interrupt rather than settling
              // as if the worker had finished.
              if (entry.plannerStopping) return "plannerStop" as const;
              // Its worker ended the attempt (bug-forge C3 fix 1, M1): whatever its turn was
              // doing after that, the run is over — no steer's turn, no reminder.
              if (entry.workerEnded !== undefined) {
                entry.ending = true;
                return false;
              }
              if (entry.steered) {
                entry.steered = false;
                return true;
              }
              /*
               * Its turn ended without end_attempt (bug-forge C3): one reminder, as a queued
               * message that opens a turn of its own, waited for like a steer. A worker that
               * still does not call it settles as before the tool existed. Not while it
               * winds down (the request asked for it, and a verdict is optional then), nor
               * once a stop was asked for.
               */
              if (
                !reminded &&
                entry.windingDown === undefined &&
                !entry.stopRequested
              ) {
                reminded = true;
                const row = yield* store
                  .loadAttempt(ids.attemptId, input.targetId)
                  .pipe(Effect.orElseSucceed(() => undefined));
                // A turn the harness reports failed is not reminded: its session broke.
                const said = yield* Effect.result(
                  Effect.timeout(
                    harness.sessionStatus(harnessSessionId),
                    askTimeout,
                  ),
                );
                const failed =
                  said._tag === "Success" && said.success.outcome === "failed";
                // Nor while a report of its intent holds it (findings loop F6c): its turn
                // ended to wait for the verdict, end_attempt would be refused, and its
                // chain's step parks it.
                const holding = yield* store
                  .reportHoldingIntent(ids.intentId)
                  .pipe(Effect.orElseSucceed(() => undefined));
                if (
                  row !== undefined &&
                  row.end_at === null &&
                  !failed &&
                  holding === undefined
                ) {
                  // The target's wording for it (bug-forge E); when it is sent stays bit's.
                  const reminder = yield* briefText(
                    store,
                    input.targetId,
                    "end-attempt-reminder",
                  );
                  const sent = yield* Effect.result(
                    harness.prompt(
                      harnessSessionId,
                      endAttemptReminderMessage(reminder),
                      {
                        _tag: "steer",
                        urgency: "queued",
                        messageId: derivedMessageId(
                          `${ids.attemptId}/end`,
                          "reminder",
                        ),
                      },
                    ),
                  );
                  if (sent._tag === "Success") return true;
                  yield* Effect.logWarning(
                    "a worker's end_attempt reminder was not taken; it settles as it is",
                    {
                      attemptId: ids.attemptId,
                      detail: sent.failure.message,
                    },
                  );
                }
              }
              entry.ending = true;
              return false;
            }),
          );
          if (again === "plannerStop") return yield* Effect.never;
          if (!again) {
            ending = { _tag: "waited" };
            break;
          }
          // A new turn ran for the steer: an earlier turn's terminal event is not its own.
          report.narrated = undefined;
        }

        // Its last entries say whether a safety filter stopped it: a run without a recorded
        // end is labelled by them, so they are waited for (round workerfb1).
        if (entry.workerEnded === undefined)
          yield* Effect.sleep("10 millis").pipe(
            Effect.repeat({ while: () => report.narrated === undefined }),
            Effect.timeoutOption(NARRATED_END_WAIT),
          );
        yield* Fiber.interrupt(narrator);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.andThen(
                Effect.sync(() => {
                  ending = { _tag: "crashed", detail: Cause.pretty(cause) };
                }),
                Effect.failCause(cause),
              ),
        ),
      ),
    ).pipe(
      Effect.tapCause((cause) =>
        Effect.logError("a run supervisor ended abnormally", {
          attemptId: ids.attemptId,
          cause,
        }),
      ),
      Effect.ensuring(
        Deferred.fail(
          gate,
          new RunRefused({
            reason: "store_unavailable",
            detail:
              "the run was torn down before it started; nothing was prompted and the attempt, if a row was written, is left for the startup sweep to reconcile",
          }),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          startingRuns.delete(ids.attemptId);
          releasingStarts.delete(ids.attemptId);
          startStops.delete(ids.attemptId);
        }),
      ),
      /*
       * The chain's next step, in this fiber, once the attempt has settled and its
       * authority is revoked (fix 1, H1). The fiber — and with it the place under the
       * target's "Run at most (whole target)", the entry in `running` and Stop worker… —
       * lasts until the step has taken the handoff summary and ended the session.
       * Interruptible: a Stop during the summary pauses the chain ({@link pauseAfterStop}).
       * Not while this layer closes: a shutdown's settlements are driven on by the next
       * start's sweep, from their stored position.
       */
      Effect.andThen(
        Effect.suspend(() => {
          if (!started || closing) return Effect.void;
          chained = true;
          return chainLock(ids.intentId)
            .withPermit(
              chainStep(
                input.targetId,
                ids.intentId,
                {
                  workspace: input.workspace,
                  title: input.title,
                  targetFolder: input.targetFolder,
                },
                () => supervised.get(ids.attemptId)?.stopRequested === true,
              ),
            )
            .pipe(
              Effect.onInterrupt(() =>
                supervised.get(ids.attemptId)?.handoffStopped === true
                  ? pauseAfterStop(input.targetId, ids.intentId, ids.attemptId)
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logError(
                      "a worker chain step failed; the intent stays as it is and the next start's sweep tries again",
                      { intentId: ids.intentId, cause },
                    ),
              ),
            );
        }),
      ),
      // A run stopped (or broken) during its turn never reached the step above: its chain
      // step runs here, to the end — it asks no summary, so it is short.
      Effect.ensuring(
        Effect.suspend(() =>
          started && !closing && !chained
            ? chainLock(ids.intentId)
                .withPermit(
                  chainStep(
                    input.targetId,
                    ids.intentId,
                    {
                      workspace: input.workspace,
                      title: input.title,
                      targetFolder: input.targetFolder,
                    },
                    () => supervised.get(ids.attemptId)?.stopRequested === true,
                  ),
                )
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError(
                      "a worker chain step failed after a stop; the intent stays as it is and the next start's sweep tries again",
                      { intentId: ids.intentId, cause },
                    ),
                  ),
                )
            : Effect.void,
        ),
      ),
      // Last: the entry — its place under the target's cap — and the activity of a run that
      // started. Every path of its chain step that hands the intent on has ended its session
      // by then (checked in goal port P6 for P5 review F1). Then the goal loop hears that a
      // run ended (slice 6c): a dispatch check of every goal of its target (goal port W1).
      // Only a run that started says so, so a refused start is retried on the next check
      // rather than in a loop.
      Effect.ensuring(
        Effect.suspend(() =>
          started
            ? Effect.andThen(
                Effect.sync(() => {
                  supervised.delete(ids.attemptId);
                  untaken.delete(ids.attemptId);
                }),
                Effect.andThen(
                  activity.end(ids.attemptId),
                  closing
                    ? Effect.void
                    : announce(signals, {
                        _tag: "runEnded",
                        targetId: input.targetId,
                        goalId: ids.goalId,
                        intentId: ids.intentId,
                      }),
                ),
              )
            : Effect.void,
        ),
      ),
      Effect.provideService(AgentHarness, resolved.harness),
    );
  };

  /* ── Starting one attempt ─────────────────────────────────────────────── */

  /**
   * Claims the intent, chooses where the worker runs, builds its message and forks its
   * supervisor; answers once the prompt is accepted or refused.
   *
   * `start.mode` says how the claim relates to the intent's chain (`ClaimMode`), and the
   * worker is the chain's worker at `mode.index`. An explicit harness, model or options from
   * the operator override that worker's pill. `start.handoff` makes the message the
   * "Next-worker handoff" brief about the attempt before; otherwise it is the "Worker
   * attempt brief".
   */
  const begin = Effect.fnUntraced(function* (
    input: RunInput,
    start: {
      readonly mode: ClaimMode;
      readonly handoff?: HandoffSource | undefined;
      readonly continuation?:
        | { readonly replacesAttemptId: string; readonly note: string }
        | undefined;
      readonly resumedFrom?: string | undefined;
      /**
       * The definition the chain worker runs as, when Resume in another worker… chose one
       * other than its own (slice 5b). Absent: the chain worker's.
       */
      readonly definitionId?: string | undefined;
      /**
       * The intent's work was held by its goal's pause (slice 6d): the new attempt gets the
       * "Resume after pause" brief about the attempt before it instead of the handoff brief.
       */
      readonly afterPause?: boolean | undefined;
      /**
       * The chain attempt the claim goes back to if this start is refused (fix 3, F2): a
       * chain's next worker that cannot start hands the claim straight back, so the intent
       * is never open between two workers. Without it a refused start reopens the intent as
       * it was.
       */
      readonly handBackTo?: string | undefined;
      /**
       * A resumable attempt whose harness session this start reopens when it runs as the same
       * chain worker, definition and harness instance (bug-forge C4); anything else, or a
       * session the harness no longer holds, starts fresh from {@link handoff}.
       */
      readonly reopenFrom?: AttemptRow | undefined;
      /**
       * The first workers of this new chain run that could not start, by place (round
       * workerfb1): their history is written once the run they are part of exists.
       */
      readonly couldNotStart?: readonly number[] | undefined;
      /**
       * The attempts that worked in {@link reopenFrom}'s session before it, newest first,
       * each with its number among the intent's attempts (bug-forge C4 fix 1, L2): its
       * `continues_attempt_id` lineage back to the attempt that opened the session. What the
       * resume message names when `reopenFrom` itself never had a turn there.
       */
      readonly reopenLineage?:
        | readonly { readonly row: AttemptRow; readonly number: number }[]
        | undefined;
      /**
       * This start wakes a parked worker with the verdict it is owed (findings loop F6c):
       * it reopens {@link reopenFrom}'s session as it stands — the attempt ended its turn to
       * wait, so nothing about how it ended bars the reopen.
       *
       * `reopenOnly`: the verdict is an acceptance, which leaves a fresh worker nothing to
       * do. A session that cannot be reopened then refuses the start, and `said.noReopen`
       * carries why, so the caller can tell it from any other refusal.
       */
      readonly wake?:
        | {
            readonly reopenOnly: boolean;
            readonly said: { noReopen?: string };
          }
        | undefined;
    },
  ) {
    const attemptId = identifier.newAttemptId();
    const workerId = identifier.prefixed("wk");

    // Wait for the control plane's URLs before claiming anything: a start that arrives
    // before the listener is up waits here rather than holding a claim it cannot use.
    yield* endpoints.urls;

    const claimed = yield* Effect.result(
      Effect.scoped(
        Effect.flatMap(stores.open(input.targetId), (store) =>
          store.claimIntent(
            {
              callerScope: operatorScope(input.targetId),
              targetId: input.targetId,
            },
            input.intentId,
            attemptId,
            start.mode,
          ),
        ),
      ),
    );
    if (claimed._tag === "Failure") return yield* refuse(claimed.failure);
    const claim: ClaimResult = claimed.success;
    let handedOver = false;
    /**
     * Gives the claim back for a start that does not succeed (fix 3, F2): to the chain
     * attempt it came from, or to open exactly as it was — a refused Run gives back the
     * chain run it took. Only a claim this start still holds moves.
     */
    const releaseClaim: Effect.Effect<void> = Effect.scoped(
      Effect.flatMap(stores.open(input.targetId), (store) => {
        if (start.handBackTo !== undefined)
          return store.handBackClaim(
            claim.intentId,
            attemptId,
            start.handBackTo,
          );
        // The operator stopped this start (goal port D1, W1 review L1): the intent goes back
        // to open paused, so Plan automatically does not start it again at once — also when
        // the server's shutdown overtakes the release (G1 review L2, R04): `by` already tells
        // an operator's stop from a shutdown's, so closing changes nothing here.
        const stopped = startStops.get(attemptId);
        return store.undoClaim(
          claim.intentId,
          attemptId,
          start.mode._tag === "new_run",
          stopped?.by === "operator"
            ? { stopReason: stopped.reason }
            : undefined,
        );
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("could not give back a refused start's claim", {
          intentId: claim.intentId,
          attemptId,
          cause,
        }),
      ),
    );

    const result = yield* Effect.result(
      Effect.gen(function* () {
        const read = yield* Effect.result(
          Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              Effect.all({
                intent: store.intent(claim.intentId),
                settings: store.goalSettings(claim.goalId),
                template: briefText(
                  store,
                  input.targetId,
                  start.handoff === undefined
                    ? "worker-attempt"
                    : start.afterPause === true
                      ? "resume-after-pause"
                      : "next-worker-handoff",
                ),
                scope: Effect.result(
                  readScopeBlock(store, input.targetId, "worker"),
                ),
                // A reopened session's task is the worker brief, read afresh (bug-forge C4).
                attemptTemplate: briefText(
                  store,
                  input.targetId,
                  "worker-attempt",
                ),
                // The reopened session's own text (bug-forge E): its first line stays bit's.
                resumedTemplate: briefText(
                  store,
                  input.targetId,
                  "resumed-session",
                ),
                // "Run at most (whole target)" (goal port W1).
                runLimit: store.targetRunLimit(input.targetId),
                drafts: Effect.orElseSucceed(
                  store.draftConditionsForIntent(claim.intentId),
                  () => [] as readonly { readonly conditions: string }[],
                ),
                /*
                 * What earlier attempts of this intent recorded as positive and triage
                 * dismissed afterwards (F4 review 1, L1), one line each, by attempt number.
                 * A handoff carries the attempt before it; a worker started from the first
                 * worker again has no handoff, and was told nothing — while that attempt's
                 * own summary still said it completed the intent.
                 */
                earlierDismissed: Effect.orElseSucceed(
                  Effect.gen(function* () {
                    const claims = (yield* store.triagesForIntent(
                      claim.intentId,
                    )).filter(stoppedCounting);
                    if (claims.length === 0) return undefined;
                    const attempts = yield* store.attemptsForIntent(
                      claim.intentId,
                    );
                    return claims
                      .map((each) => {
                        const at = attempts.findIndex(
                          (attempt) => attempt.id === each.attemptId,
                        );
                        return `- ${lateDismissalLine(each, at < 0 ? "an earlier attempt" : `attempt ${String(at + 1)}`)}`;
                      })
                      .join("\n");
                  }),
                  () => undefined,
                ),
                // How many earlier attempts of the intent ended *markers absent* (F5
                // review 1, L4): what a finding intent's next worker is told to re-run.
                reportedAbsent: Effect.orElseSucceed(
                  Effect.map(
                    store.attemptsForIntent(claim.intentId),
                    (rows) =>
                      rows.filter(
                        (row) =>
                          row.id !== attemptId &&
                          row.end_result === "markers_absent",
                      ).length,
                  ),
                  () => 0,
                ),
                // What a finding intent's claim reached behind an in-scope endpoint (round
                // contexts3): its report names it as the impact.
                reached: reachedByFinding(
                  store,
                  input.targetId,
                  claim.goalId,
                  claim.intentId,
                ),
                /*
                 * The observations of the intent's earlier attempts that a result check
                 * contests (F5 review 3, L2): what a worker started with no handoff — an
                 * open intent run again from its first worker, a reopened session — is told
                 * in its Worker attempt brief, as a handoff tells the next worker.
                 */
                contestedEarlier: Effect.orElseSucceed(
                  Effect.gen(function* () {
                    const lines = contestedLines({
                      attemptId,
                      intentAttempts: yield* store.attemptsForIntent(
                        claim.intentId,
                      ),
                      observations: yield* store.observationsForIntent(
                        claim.intentId,
                      ),
                      scope: "intent",
                      self: "this attempt",
                    });
                    return lines.length === 0
                      ? undefined
                      : lines.map((line) => `- ${line}`).join("\n");
                  }),
                  () => undefined,
                ),
                // The worker skills the target offers now (findings loop F3): the brief
                // names only the intent's skills that are still there to open.
                // bit's own worker skills are always there (encv D6).
                offeredSkills: Effect.map(
                  Effect.orElseSucceed(
                    Effect.map(store.skillSet(input.targetId), (set) =>
                      set.skills
                        .filter(
                          (skill) =>
                            skill.role === "worker" && skill.problem === null,
                        )
                        .map((skill) => skill.name),
                    ),
                    () => [] as readonly (string | null)[],
                  ),
                  (names): readonly (string | null)[] => [
                    ...BIT_WORKER_SKILLS.map((skill) => skill.name),
                    ...names,
                  ],
                ),
              }),
            ),
          ),
        );
        if (read._tag === "Failure") return yield* refuse(read.failure);
        const {
          intent,
          settings,
          template,
          attemptTemplate,
          resumedTemplate,
          scope,
          drafts,
          runLimit,
          offeredSkills,
          earlierDismissed,
          reportedAbsent,
          reached,
          contestedEarlier,
        } = read.success;
        if (intent === undefined) {
          return yield* new RunRefused({
            reason: "intent_not_found",
            detail: `intent ${claim.intentId} could not be read back after it was claimed`,
          });
        }
        const chain = effectiveChain(
          intent,
          settings.settings.defaultWorker,
          settings.settings.fallbackWorker,
        );
        const inChain = chain[start.mode.index];
        // A parked worker is woken as what it was started as: the goal's default may have
        // changed meanwhile, which is for the workers that have not started.
        const chainWorker =
          inChain !== undefined &&
          start.wake !== undefined &&
          start.reopenFrom?.chain_index === start.mode.index
            ? workerAsStarted(inChain, start.reopenFrom)
            : inChain;
        if (chainWorker === undefined) {
          return yield* new RunRefused({
            reason: "intent_not_open",
            detail: `intent ${claim.intentId}'s chain has ${String(chain.length)} worker(s); there is no worker ${String(start.mode.index + 1)}`,
          });
        }
        // Resume in another worker… may run that chain worker as another definition (slice
        // 5b); its pill stays the chain worker's.
        const worker =
          start.definitionId === undefined
            ? chainWorker
            : { ...chainWorker, definitionId: start.definitionId };
        // The worker's agent, from the target's loaded set (goal port slice F): its persona
        // goes into the system prompt. A name the set no longer holds is refused by name,
        // never replaced. Its tools are the worker role's whatever its file says.
        const agent = yield* Effect.result(
          Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              agentNamed(store, input.targetId, worker.definitionId, "worker"),
            ),
          ),
        );
        if (agent._tag === "Failure") return yield* refuse(agent.failure);

        // The operator's explicit pick, else the chain worker's pill, else the intent's old
        // suggestion (`chooseHarness`). A pill on "the server's default" with no suggestion
        // is **the first configured instance** (goal port P5, D4), named here so the
        // resolver refuses it by name when it is not ready rather than moving the worker
        // to whichever instance happens to be up — as the planner's stages do.
        // The goal's default worker already carries the intent's own suggestion, which wins
        // over it (`effectiveChain`, goal port P6): resolved by name like any pill, so a
        // suggested instance that is down is refused, never left for the default.
        // A pill's model and thinking are its instance's: an operator who picks another
        // instance for this run does not take them along.
        const pillApplies =
          input.instanceId === undefined ||
          worker.pill.harness === null ||
          worker.pill.harness === input.instanceId;
        const explicit = {
          instanceId:
            input.instanceId ??
            worker.pill.harness ??
            (claim.suggestion.instanceId === null
              ? defaultPillInstance(resolver.instances)?.instance.instanceId
              : undefined),
          model:
            input.model ??
            (pillApplies ? worker.pill.model : null) ??
            undefined,
          modelOptions: input.modelOptions,
        };
        const chosen = yield* Effect.result(
          chooseHarness(resolver, explicit, claim.suggestion),
        );
        if (chosen._tag === "Failure")
          return yield* refuse(chosen.failure, {
            pinned:
              start.continuation !== undefined ||
              start.resumedFrom !== undefined,
          });
        const choice = chosen.success;
        /*
         * Resume reopens the paused attempt's own session (bug-forge C4) — the same chain
         * worker, as the same definition, on the same harness instance (the model and thinking
         * may change). Another worker or instance starts fresh, as before; a session the
         * harness no longer holds, or holds in a directory that is not that attempt's folder,
         * starts fresh too and says why.
         */
        const from = start.reopenFrom;
        let reopen: Dispatch["reopen"];
        let reopenRefused: string | undefined;
        if (
          from !== undefined &&
          from.harness_session_id !== null &&
          from.harness_instance_id === choice.resolved.instance.instanceId &&
          from.chain_index === start.mode.index &&
          (from.definition_id ?? definitionOfWorker(from.worker)) ===
            worker.definitionId
        ) {
          const sessionId = from.harness_session_id;
          const own = from.folder ?? input.workspace;
          const asked = yield* sessionReopen({
            harness: choice.resolved.harness,
            sessionId,
            ownRoleId: (directory) =>
              sameDirectory(directory, own) ? from.id : undefined,
            directoryWords: "attempt folders",
          });
          if (asked._tag === "resume")
            reopen = { fromAttemptId: from.id, sessionId };
          else reopenRefused = asked.detail;
          // A wake on an accepted report reopens or does nothing (F6c): refused, no fresh
          // worker starts and this start's attempt id is never stored (F6c fix 1, n7).
          const noFresh =
            asked._tag !== "resume" && start.wake?.reopenOnly === true;
          yield* Effect.logInfo(
            asked._tag === "resume"
              ? start.wake === undefined
                ? "Resume reopens the paused attempt's harness session"
                : "a wake reopens the parked attempt's harness session"
              : noFresh
                ? "a wake could not reopen the parked attempt's session; its report was accepted, so no fresh worker starts and the acceptance completes the intent"
                : start.wake === undefined
                  ? "Resume could not reopen the paused attempt's session; it starts fresh"
                  : "a wake could not reopen the parked attempt's session; a fresh worker starts in its place",
            {
              intentId: claim.intentId,
              ...(noFresh ? {} : { attemptId }),
              fromAttemptId: from.id,
              harnessSessionId: sessionId,
              detail: asked.detail,
            },
          );
        } else if (from !== undefined && start.wake !== undefined) {
          // A wake that would run as another worker, definition or instance than the one
          // parked (its pill changed meanwhile): said as a refusal
          // to reopen, since the session is one this start cannot carry on.
          reopenRefused =
            from.harness_session_id === null
              ? "the parked attempt recorded no harness session"
              : "the worker would now run on another harness instance or as another definition than the session was opened with";
        }
        if (start.wake?.reopenOnly === true && reopen === undefined) {
          start.wake.said.noReopen =
            reopenRefused ?? "its session could not be reopened";
          return yield* new RunRefused({
            reason: "harness_not_ready",
            detail: `the parked worker's session could not be reopened (${start.wake.said.noReopen}); nothing was started`,
          });
        }
        // The worker's thinking level, when the operator chose no options of their own.
        const modelOptions =
          choice.modelOptions ??
          (input.modelOptions === undefined &&
          pillApplies &&
          worker.pill.thinking !== null
            ? yield* resolveThinkingOptions(
                choice.resolved.harness,
                choice.model ?? choice.resolved.harness.instance.defaultModel,
                worker.pill.thinking,
                "a worker",
              )
            : undefined);
        if (choice.fallback !== null) {
          yield* Effect.logWarning(
            "an intent suggested a harness this server could not give it; the default was used",
            {
              intentId: claim.intentId,
              requested: choice.fallback.requested,
              reason: choice.fallback.reason,
            },
          );
        }
        if (scope._tag === "Failure") {
          yield* Effect.logWarning(
            "a worker's scope could not be read; it was prompted without a scope block",
            {
              targetId: input.targetId,
              intentId: claim.intentId,
              failure: scope.failure._tag,
            },
          );
        }
        const scopeBlock =
          scope._tag === "Failure" ? undefined : scope.success.block;

        // Its own folder inside the target's (goal port W1), or none for a target without a
        // folder of its own, which runs in the server's workspace root as before.
        // A reopened session keeps the folder it was made in (bug-forge C4): Claude Code finds
        // its conversation by working directory, and Pi keeps it per directory.
        const folder =
          reopen !== undefined
            ? (from?.folder ?? undefined)
            : input.targetFolder === false
              ? undefined
              : attemptFolderOf(input.workspace, attemptId);
        const folders =
          folder === undefined
            ? undefined
            : {
                own: folder,
                shared: input.workspace,
                previous: start.handoff?.folder ?? undefined,
              };
        // The intent's skills a worker can open now, as its brief names them (findings F3).
        const briefSkills = intent.workerSkills.filter((name) =>
          offeredSkills.includes(name),
        );
        /*
         * The intent's words as its worker reads them (findings loop F5): the question,
         * and after it what its kind asks — a finding intent's markers verbatim, the
         * intents to read first, the shape its end takes. Carried inside the question,
         * which every brief names, so a target's own brief file cannot drop it.
         */
        const kindBrief: IntentKindBrief = {
          intentId: intent.intentId,
          kind: intent.kind,
          markers: intent.markers,
          linkedIntentIds: intent.linkedIntentIds,
          statement: intent.statement,
          /*
           * A Negative end on a finding intent is not triaged; the guard is the chain. So
           * a worker that follows one is told, inside the question, that the earlier "no"
           * is a claim to check and it re-runs the markers itself (F5 review 1, L4: the
           * note used to ride in the handoff's optional summary, and a brief file that
           * leaves the summary out dropped it).
           */
          reportedAbsent,
          reached,
        };
        const briefQuestion = withIntentKind(claim.question, kindBrief);
        // The briefing `bit_read_task` hands it (slice F): the brief bit used to send as
        // its first message, with no opening — the persona is in its system prompt.
        const ordinaryBriefing =
          reopen !== undefined
            ? workerBriefText(attemptTemplate, {
                question: briefQuestion,
                scopeBlock,
                continuationNote: undefined,
                earlierAttempts: claim.earlierAttempts,
                earlierDismissed,
                folders:
                  folders === undefined
                    ? undefined
                    : { ...folders, previous: undefined },
                skills: briefSkills,
                contested: contestedEarlier,
              })
            : start.handoff === undefined
              ? workerBriefText(template, {
                  question: briefQuestion,
                  scopeBlock,
                  continuationNote: start.continuation?.note,
                  earlierAttempts: claim.earlierAttempts,
                  earlierDismissed,
                  folders,
                  skills: briefSkills,
                  contested: contestedEarlier,
                })
              : start.afterPause === true
                ? resumeAfterPauseBriefText(template, {
                    thesis: briefQuestion,
                    conditions: drafts
                      .map((draft) => draft.conditions)
                      .filter((text) => text.trim() !== "")
                      .join("\n"),
                    attemptNumber: start.handoff.attemptNumber,
                    attemptId: start.handoff.attemptId,
                    outcome: start.handoff.outcome,
                    summary: start.handoff.summary,
                    summaryMissing: start.handoff.summaryMissing,
                    dismissed: start.handoff.dismissed,
                    contested: start.handoff.contested,
                    lastRequests: start.handoff.lastRequests,
                    woundDown: start.handoff.woundDown,
                    cutOff: start.handoff.cutOff,
                    scopeBlock,
                    folders,
                  })
                : handoffBriefText(template, {
                    thesis: briefQuestion,
                    conditions: drafts
                      .map((draft) => draft.conditions)
                      .filter((text) => text.trim() !== "")
                      .join("\n"),
                    attemptNumber: start.handoff.attemptNumber,
                    attemptId: start.handoff.attemptId,
                    outcome: start.handoff.outcome,
                    summary: start.handoff.summary,
                    summaryMissing: start.handoff.summaryMissing,
                    dismissed: start.handoff.dismissed,
                    contested: start.handoff.contested,
                    lastRequests: start.handoff.lastRequests,
                    scopeBlock,
                    folders,
                  });
        /*
         * The goal's fallback worker is told first who ran before it and what they declined
         * (round workerfb1). Everything after that is an ordinary worker's.
         */
        const briefing =
          chainWorker.from !== "fallback"
            ? ordinaryBriefing
            : `${fallbackWorkerSection(
                workersBefore(
                  yield* Effect.scoped(
                    Effect.flatMap(stores.open(input.targetId), (store) =>
                      endedBefore(
                        store,
                        intent,
                        start.mode.index,
                        start.couldNotStart,
                      ),
                    ),
                  ).pipe(Effect.mapError(refuse)),
                ),
              )}${ordinaryBriefing}`;
        /*
         * The attempt the worker last worked as in this session (bug-forge C4 fix 1, L2): the
         * one reopened, unless its first message never reached the session (a crash between
         * its row and its session) — then the newest one before it that had a turn there,
         * which is what the worker remembers. Read from the session's own marks; a read that
         * fails keeps the attempt reopened.
         */
        const told =
          reopen !== undefined && from !== undefined
            ? yield* lastWorkedAs(
                choice.resolved.harness,
                reopen.sessionId,
                start.reopenLineage ?? [
                  {
                    row: from,
                    number: start.handoff?.attemptNumber ?? 1,
                  },
                ],
              )
            : undefined;
        // A report the reopened session submitted and has not read the verdict of
        // (findings loop F6b-1): named in its first message. A read that fails names none.
        const pendingReport =
          told === undefined
            ? undefined
            : yield* Effect.scoped(
                Effect.flatMap(stores.open(input.targetId), (store) =>
                  store.pendingReportOf(told.row.id),
                ),
              ).pipe(Effect.orElseSucceed(() => undefined));
        /*
         * The verdicts bit owes this intent's worker (findings loop F6c), in full, in the
         * first message of whichever worker starts on it: the parked session bit reopens
         * (its own reports), or a fresh worker — the fallback when that session would not
         * reopen, a Resume in another worker, a Run after a stop. One place, so a verdict
         * can never be lost between two workers. With them, the intent's standing verdict
         * though bit delivered it before (F6c fix 1, L1): the worker that took it may have
         * died before it acted. A read that fails tells none, and the owed ones stay owed.
         */
        const owed = yield* Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            verdictsOwed(store, claim.intentId),
          ),
        ).pipe(Effect.orElseSucceed(() => [] as readonly OwedVerdict[]));
        // The attempt that opened the reopened session: its reports are this session's own.
        const sessionOpener =
          reopen === undefined || from === undefined
            ? undefined
            : ((start.reopenLineage ?? []).at(-1)?.row.id ?? from.id);
        const own = (each: OwedVerdict) =>
          each.sessionAttemptId === sessionOpener;
        // One block per audience: its own session or another worker's, told for the
        // first time or again (F6c fix 1, L1). A report is in exactly one of them.
        const verdictText = [
          reportVerdictBlock(
            owed.filter((each) => own(each) && !each.again),
            { own: true },
          ),
          reportVerdictBlock(
            owed.filter((each) => own(each) && each.again),
            { own: true, again: true },
          ),
          reportVerdictBlock(
            owed.filter((each) => !own(each) && !each.again),
            {
              own: false,
              because:
                start.wake !== undefined && reopen === undefined
                  ? `Its session could not be reopened ${inBrackets(reopenRefused ?? "no reason was given")}, so you are told in its place.`
                  : "No worker was waiting for the verdict, so you are told in its place.",
            },
          ),
          reportVerdictBlock(
            owed.filter((each) => !own(each) && each.again),
            { own: false, because: VERDICT_TOLD_AGAIN_BECAUSE },
          ),
        ]
          .filter((block) => block !== "")
          .join("\n\n");
        // A reopened session is told what changed, in the brief's own words (bug-forge C4);
        // any other start gets the trigger pointing at its task.
        const task =
          told !== undefined
            ? resumedSessionMessage(resumedTemplate, {
                pendingReport,
                attemptId,
                previousAttemptId: told.row.id,
                previousNumber: told.number,
                story: resumedStoryOf(
                  told.row,
                  // Who settled it (F6c fix 1, n1). A read that fails says the server.
                  yield* Effect.scoped(
                    Effect.flatMap(stores.open(input.targetId), (store) =>
                      store.attemptSettledBy(told.row.id),
                    ),
                  ).pipe(Effect.orElseSucceed(() => undefined)),
                ),
                uncertainCalls:
                  told.row.uncertain_call === null
                    ? []
                    : told.row.uncertain_call.split("\n"),
                verdicts: verdictText,
              })
            : taskReadyMessage(
                start.handoff === undefined
                  ? "worker-attempt"
                  : start.afterPause === true
                    ? "worker-resume"
                    : "worker-handoff",
                undefined,
                verdictText,
              );
        /*
         * The facts this attempt is told (findings loop F2), in its system prompt so a
         * compaction cannot touch them. An attempt that carries another on — the same chain
         * worker resumed (in a reopened session or a fresh one), a continuation after a
         * restart — is told what that attempt was told: the revision stamped on it,
         * whatever was approved since. Any other start, a Resume in another worker
         * included, takes the target's current set. The revision read here is the one
         * stamped on the new attempt's row, so the row names what was rendered.
         *
         * One attempt is told none (F2 review 1, L3): one that reopens the **session** of an
         * attempt started before facts existed (no revision stamped). That session was
         * never told any, and a harness keeps the system prompt a session was first opened
         * with, so the reopened attempt keeps the null stamp and its prompt has no facts
         * block; its observations copy the null.
         */
        const carriesOn =
          start.continuation?.replacesAttemptId ??
          // A wake carries its parked attempt on, though the claim is handed over (F6c).
          (start.mode._tag === "continue" || start.wake !== undefined
            ? start.resumedFrom
            : undefined);
        const toldNone =
          reopen !== undefined &&
          from !== undefined &&
          from.facts_revision === null;
        const facts = yield* Effect.result(
          Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              Effect.gen(function* () {
                if (toldNone) return undefined;
                const before =
                  carriesOn === undefined
                    ? undefined
                    : yield* store.loadAttempt(carriesOn, input.targetId);
                // Those that reach its intent's nodes (surface tree ST4), at that revision.
                return yield* store.factsForIntent(
                  input.targetId,
                  claim.intentId,
                  before !== undefined &&
                    (start.continuation !== undefined ||
                      before.chain_index === start.mode.index)
                    ? (before.facts_revision ?? undefined)
                    : undefined,
                );
              }),
            ),
          ),
        );
        if (facts._tag === "Failure") return yield* refuse(facts.failure);
        /*
         * The constraints this attempt is given (surface tree ST3b-2), in its system prompt:
         * the approved ones that reach its intent's nodes, and how
         * many sit below them. The same list is stamped on the attempt, so a later change is
         * compared against what the session holds.
         *
         * A reopened session keeps the system prompt it was first opened with, so its new
         * attempt is stamped with the reopened attempt's list, not today's — and what changed
         * since goes into its first message, which is where a reopened session is told
         * anything.
         */
        const constraints = yield* Effect.result(
          Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              Effect.gen(function* () {
                if (reopen !== undefined && from !== undefined) {
                  const held = yield* store.constraintsForAttempt(
                    input.targetId,
                    from.id,
                    claim.intentId,
                  );
                  return {
                    stamp: {
                      revision: held.now.revision,
                      constraints: held.prompt,
                    },
                    // Its first message tells it what changed: it then holds today's list.
                    sent: {
                      revision: held.now.revision,
                      constraints: held.now.given,
                    },
                    prompt: { given: held.prompt, below: held.now.below },
                    changes: constraintChangeLines(held.prompt, held.now.given),
                  };
                }
                const now = yield* store.constraintsForIntent(
                  input.targetId,
                  claim.intentId,
                );
                return {
                  stamp: { revision: now.revision, constraints: now.given },
                  sent: { revision: now.revision, constraints: now.given },
                  prompt: { given: now.given, below: now.below },
                  changes: [] as readonly string[],
                };
              }),
            ),
          ),
        );
        if (constraints._tag === "Failure")
          return yield* refuse(constraints.failure);
        const inYolo = yield* stores.open(input.targetId).pipe(
          Effect.flatMap((store) => store.yoloOf(claim.goalId)),
          Effect.scoped,
          Effect.map((yolo) => yolo !== undefined),
          // A worker told too little still works: it is not refused over this.
          Effect.orElseSucceed(() => false),
        );
        // The task protocol, then what a worker's observations link (goal port G1): the
        // builder Target settings' preview renders part 1 with (bug-forge D fix 1, L3).
        const systemPrompt = roleSystemPrompt(agent.success.persona, {
          role: "worker",
          facts:
            facts.success === undefined
              ? null
              : { given: facts.success.given, below: facts.success.below },
          constraints: constraints.success.prompt,
          // Nobody answers it, as its goal stands now (round yolo1); a worker that runs
          // already is told of no switch.
          ...(inYolo ? { yolo: true } : {}),
        });

        const dispatch: Dispatch = {
          ...input,
          folder,
          model: choice.model,
          modelOptions,
          // The operator's own pick, as they made it (bug-forge B fix 1): what a resume after
          // a pause runs on again.
          operatorPick:
            input.instanceId === undefined &&
            input.model === undefined &&
            input.modelOptions === undefined
              ? undefined
              : {
                  instanceId: input.instanceId ?? null,
                  model: input.model ?? null,
                  modelOptions: input.modelOptions ?? null,
                },
          goal: claim.goal,
          question: claim.question,
          // A reopened session whose constraints changed is told so with its first message.
          task:
            constraints.success.changes.length === 0
              ? task
              : `${task}\n\n${constraintsChangedMessage(constraints.success.changes, "reopened")}`,
          briefing,
          stateBase: {
            question: claim.question,
            kind: kindBrief,
            skills: briefSkills,
          },
          systemPrompt,
          factsRevision: facts.success?.revision,
          // What its start compares with what reaches it then (ST4): a carried-on attempt,
          // told an older revision, learns at once what changed since.
          factsSent:
            facts.success === undefined
              ? undefined
              : {
                  revision: facts.success.revision,
                  facts: facts.success.given,
                },
          constraints: constraints.success.stamp,
          constraintsSent: constraints.success.sent,
          permissionsSent:
            scope._tag === "Failure"
              ? undefined
              : {
                  rules: scope.success.rules,
                  revision: scope.success.permissionRevision,
                },
          fallback: choice.fallback,
          chain: {
            run: claim.chainRun,
            index: start.mode.index,
            worker: JSON.stringify(worker),
            resumedFrom: start.resumedFrom ?? null,
          },
          definitionId: worker.definitionId,
          workerSkills: intent.workerSkills,
          ...(start.continuation === undefined
            ? {}
            : { replaces: start.continuation.replacesAttemptId }),
          ...(reopen === undefined ? {} : { reopen }),
          ...(reopenRefused === undefined ? {} : { reopenRefused }),
          // Only what is owed is marked delivered: a verdict told again was marked before.
          ...(owed.every((each) => each.again)
            ? {}
            : {
                verdictsTold: owed
                  .filter((each) => !each.again)
                  .map((each) => each.reportId),
              }),
        };
        const ids = {
          goalId: claim.goalId,
          intentId: claim.intentId,
          attemptId,
          workerId,
        };

        // A place under the target's "Run at most (whole target)" (goal port W1), taken in
        // the same step as the check. A chain's next worker is the same intent: it takes its
        // finishing worker's place and is never refused.
        const full = yield* takeTargetPlace(
          input,
          { attemptId, goalId: claim.goalId },
          runLimit.maxConcurrent,
        );
        if (full !== undefined) return yield* full;

        const gate = yield* Deferred.make<RunStarted, RunRefused>();
        const fiber = fork(
          attemptId,
          supervise(dispatch, ids, gate, choice.resolved, releaseClaim),
        );
        handedOver = true;
        // A chain step stopped while its next worker starts (Stop worker… on the finishing
        // attempt, fix 3, F1) stops that start too: the chain is pausing, and a worker
        // starting under it would run with nobody to drive what follows.
        const stopStart =
          start.handBackTo === undefined
            ? Effect.void
            : Effect.flatMap(Deferred.isDone(gate), (done) =>
                done
                  ? Effect.void
                  : Effect.andThen(
                      Effect.sync(() => {
                        // Its line names the stop it came from (5a review 4, nit 2).
                        if (!startStops.has(attemptId))
                          startStops.set(attemptId, {
                            by: "chain",
                            why: `stopped while it started, because you stopped ${start.handoff?.worker == null ? "the worker before it" : `worker ${String(start.handoff.worker)}`}`,
                          });
                        releasingStarts.add(attemptId);
                      }),
                      Fiber.interrupt(fiber),
                    ),
              );
        return yield* Effect.raceFirst(
          Deferred.await(gate),
          Effect.andThen(
            Fiber.await(fiber),
            Effect.flatMap(Deferred.isDone(gate), (done) =>
              done
                ? Deferred.await(gate)
                : Effect.andThen(
                    releaseClaim,
                    Effect.fail(
                      new RunRefused({
                        reason: "store_unavailable",
                        detail:
                          "this server is shutting down and is no longer starting runs; nothing was prompted",
                      }),
                    ),
                  ),
            ),
          ),
        ).pipe(Effect.onInterrupt(() => stopStart));
      }).pipe(
        // Refused before its supervisor was forked: the claim goes back here. After, the
        // supervisor gives it back itself, before it answers.
        Effect.ensuring(
          Effect.suspend(() => (handedOver ? Effect.void : releaseClaim)),
        ),
      ),
    );
    if (result._tag === "Success") return result.success;
    return yield* result.failure;
  });

  /* ── The chain's next step (goal-loop slice 5a) ───────────────────────── */

  /**
   * Stop worker… during a handoff summary (fix 1, H1): the summary is recorded as missing,
   * the session is ended, and the chain pauses — the intent goes back to open and offers
   * Resume in another worker…, as any stop does. Uninterruptible: it runs as the stop.
   */
  const pauseAfterStop = (
    targetId: string,
    intentId: string,
    attemptId: string,
  ): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* stores.open(targetId);
        const before = yield* store.loadAttempt(attemptId, targetId);
        // A summary already stored stays (fix 3, F3): the stop came after it.
        const stored = before?.handoff_state === "stored";
        if (!stored) {
          yield* store.recordHandoff(attemptId, {
            state: "missing",
            summary: null,
            reason: "stopped by the operator while it wrote it",
          });
        }
        const attempt = yield* store.loadAttempt(attemptId, targetId);
        if (attempt !== undefined) yield* endAttemptSession(attempt);
        // The claim may have passed to the next worker's start this stop ended (fix 3, F1):
        // the chain pauses from whichever of its attempts holds it, once that has settled.
        const intent = yield* store.intent(intentId);
        if (intent?.status !== "claimed" || intent.claimedByAttemptId === null)
          return;
        const holder =
          intent.claimedByAttemptId === attemptId
            ? attempt
            : yield* store.loadAttempt(intent.claimedByAttemptId, targetId);
        if (
          holder === undefined ||
          holder.status === "running" ||
          holder.chain_run !== intent.chainRun
        )
          return;
        yield* store
          .endChain({
            intentId,
            heldBy: holder.id,
            status: "open",
            kind: "intent.chain.paused",
            payload: {
              why: stored
                ? "stopped by the operator after its handoff summary was written"
                : "stopped by the operator while it wrote its handoff summary",
              status: attempt?.status ?? null,
            },
          })
          .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a stopped handoff could not be recorded", {
          attemptId,
          cause,
        }),
      ),
    );

  /**
   * The chain step found the operator's stop (fix 2, L-2): no summary is asked (or the one
   * being written is abandoned), no next worker starts, and the chain pauses as any stop
   * does. `missing` names when the stop came, for a summary not yet recorded.
   */
  const pauseStopped = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intentId: string,
    attempt: AttemptRow,
    missing: string | undefined,
  ) {
    if (missing !== undefined) {
      yield* store.recordHandoff(attempt.id, {
        state: "missing",
        summary: null,
        reason: `stopped by the operator ${missing}`,
      });
    }
    yield* endAttemptSession(attempt);
    yield* store
      .endChain({
        intentId,
        heldBy: attempt.id,
        status: "open",
        kind: "intent.chain.paused",
        payload: { why: "stopped by the operator", status: attempt.status },
      })
      .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
    yield* Effect.logInfo("a worker chain paused on the operator's stop", {
      intentId,
      attemptId: attempt.id,
    });
  });

  /* ── The fallback worker and the evaluator (round workerfb1) ──────────── */

  /**
   * What is found of a settled attempt that ended without a positive: what bit saw itself,
   * else — where the goal names a fallback worker — what the worker evaluator says, else
   * *not checked*, and the worker's answer stands. Its row keeps it. `null`: nobody looks.
   */
  const lookAtWorker = (
    store: ObservationStore["Service"],
    attempt: AttemptRow,
    evaluate: boolean,
    stopRequested: () => boolean,
  ): Effect.Effect<AttemptCheck | null | "stopped", unknown> =>
    Effect.suspend(() => {
      if (supervised.has(attempt.id))
        return lookOnce(store, attempt, evaluate, stopRequested);
      // A step with no run of its own, after a triage or a restart: Stop finds it here.
      const alone = { attempt, stopped: false };
      readAlone.set(attempt.id, alone);
      return lookOnce(
        store,
        attempt,
        evaluate,
        () => alone.stopped || stopRequested(),
      ).pipe(Effect.ensuring(Effect.sync(() => readAlone.delete(attempt.id))));
    });

  const lookOnce = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    attempt: AttemptRow,
    evaluate: boolean,
    stopRequested: () => boolean,
  ): Effect.fn.Return<AttemptCheck | null | "stopped", unknown> {
    const taken = Effect.map(
      store.loadAttempt(attempt.id, attempt.target_id),
      (row) => row?.checked ?? null,
    );
    const found = (check: AttemptCheck) =>
      isRefused(check)
        ? Effect.as(takeBackFactMark(store, attempt), check)
        : Effect.succeed(check);
    if (attempt.checked !== null) return yield* found(attempt.checked);
    const seen = seenWorkerRefusal(attempt);
    if (seen !== undefined) {
      yield* store.recordAttemptCheck(attempt.id, seen);
      return yield* found(seen);
    }
    if (!evaluate || attempt.harness_session_id === null) return null;
    let why = "no worker evaluator runs on this server";
    const entry = supervised.get(attempt.id);
    if (entry !== undefined) entry.beingRead = true;
    if (Option.isSome(checks))
      for (let tries = 0; tries < WORKER_CHECK_TRIES; tries += 1) {
        if (stopRequested()) return "stopped";
        const answer = yield* Effect.raceFirst(
          Effect.interruptible(checks.value.run(attempt.target_id, attempt.id)),
          Effect.gen(function* () {
            while (!stopRequested()) yield* Effect.sleep("100 millis");
            return "stopped" as const;
          }),
        );
        const check = yield* taken;
        if (check !== null) {
          if (entry !== undefined) entry.beingRead = false;
          return yield* found(check);
        }
        if (stopRequested()) return "stopped";
        why = answer ?? why;
      }
    if (entry !== undefined) entry.beingRead = false;
    yield* Effect.logWarning(
      "nobody could say whether a worker's model refused part of its test, so its answer stands, marked as not checked",
      { attemptId: attempt.id, reason: why },
    );
    const unchecked: AttemptCheck = {
      answer: "not_checked",
      by: null,
      words: why,
      quote: null,
    };
    yield* store.recordAttemptCheck(attempt.id, unchecked);
    return unchecked;
  });

  /** A refused fact check's *not confirmed* is no answer: its mark on the fact goes. */
  const takeBackFactMark = (
    store: ObservationStore["Service"],
    attempt: AttemptRow,
  ): Effect.Effect<void> =>
    store.withdrawContradiction(attempt.target_id, attempt.id).pipe(
      Effect.flatMap((change) =>
        change === undefined
          ? Effect.void
          : Effect.asVoid(tellFactChange(attempt.target_id, change)),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "a refused check's mark on a fact could not be taken back; the operator can keep the fact",
          { attemptId: attempt.id, cause },
        ),
      ),
    );

  /** How the other workers of the intent's current chain run ended, without `index`'s own. */
  const endedBefore = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    index: number,
    couldNotStart: readonly number[] = [],
  ) {
    const attempts = (yield* store.attemptsForIntent(intent.intentId)).filter(
      (row) => row.chain_run === intent.chainRun && row.chain_index !== index,
    );
    // What each choice of a refused worker's instance runs is the harness's to say.
    const instances = attempts
      .filter((row) => isRefused(row.checked))
      .map((row) => row.harness_instance_id);
    if (instances.length > 0) yield* askHarnessModels(resolver, instances);
    const claims = yield* store.triagesForIntent(intent.intentId);
    const { skipped } = yield* chainCoverage(store, intent);
    return endedWorkers({
      kind: intent.kind,
      attempts,
      observations: yield* store.observationsForIntent(intent.intentId),
      skipped: [...skipped.map((each) => each.index), ...couldNotStart].filter(
        (each) => each !== index,
      ),
      familyOf: (attemptId) => {
        const row = attempts.find((each) => each.id === attemptId);
        return row === undefined ? undefined : ranFamily(resolver, row);
      },
      voided: (attemptId) =>
        claims.some(
          (claim) =>
            claim.attemptId === attemptId &&
            (claim.status === "dismissed" || claim.uncheckedAt !== null),
        ),
    });
  });

  /** Whether the chain's fallback worker, at `index`, runs now, and why. */
  const fallbackTurnAt = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    chain: readonly IntentWorker[],
    index: number,
    couldNotStart: readonly number[] = [],
  ) {
    if (intent.fallbackRan !== null)
      return { runs: false, why: "it already ran for this intent" };
    const before = yield* endedBefore(store, intent, index, couldNotStart);
    const pill = chain[index]?.pill;
    const family =
      pill === undefined
        ? undefined
        : yield* resolver
            .resolve(
              pill.harness ??
                defaultPillInstance(resolver.instances)?.instance.instanceId,
            )
            .pipe(
              Effect.flatMap((resolved) => choiceOf(pill, resolved.harness)),
              Effect.map(({ real }) =>
                real === undefined ? undefined : modelFamilyOf(real),
              ),
              Effect.orElseSucceed(() => undefined),
            );
    return fallbackTurn(
      before.map((each) => each.ending),
      family,
    );
  });

  /** Why the fallback worker ran, or was not needed, in the intent's history. */
  const recordTurn = (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    index: number,
    turn: FallbackTurn,
  ) =>
    // One that ran already is passed by: that it ran, and why, is what the history says.
    !turn.runs && intent.fallbackRan !== null
      ? Effect.void
      : store.recordChainEvent({
          intentId: intent.intentId,
          kind: turn.runs ? FALLBACK_RUNS_KIND : FALLBACK_SKIPPED_KIND,
          payload: { index, why: turn.why, chainRun: intent.chainRun },
        });

  /** The place of the chain's next worker, from `from`: past a fallback nobody needs. */
  const pastFallback = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    chain: readonly IntentWorker[],
    from: number,
  ) {
    let next = from;
    while (chain[next]?.from === "fallback") {
      const turn = yield* fallbackTurnAt(store, intent, chain, next);
      if (turn.runs) break;
      yield* recordTurn(store, intent, next, turn);
      next += 1;
    }
    return next;
  });

  /**
   * What follows an attempt of an intent's chain, once it has settled.
   *
   * Reads everything from the store, so it is the same step whether it runs right after a
   * settlement or from the startup sweep after a restart:
   *
   * 1. **A positive observation** in the attempt completes the intent as Positive; the
   *    remaining workers are skipped.
   * 2. **A stop, an uncertain or an interrupted attempt** does not advance the chain: the
   *    intent goes back to open and offers Resume in another worker….
   * 3. **The last worker** ended: the intent completes with its derived outcome — or goes
   *    back to open when the chain recorded nothing, since an absence of evidence is not an
   *    outcome.
   * 4. **Otherwise** the finishing worker is asked for its handoff summary (a failed one is
   *    skipped with its reason, never asked), its session is ended, and the next worker
   *    starts with the "Next-worker handoff" brief. A worker that cannot start is skipped
   *    with its reason and the one after it is tried.
   *
   * Reaching an outcome ends every worker session of the intent and revokes every
   * credential.
   */
  const chainStep = (
    targetId: string,
    intentId: string,
    placement: Placement,
    /** Whether the operator stopped the finishing attempt (fix 2, L-2). */
    stopRequested: () => boolean = () => false,
    /**
     * Why the parked attempt that holds the intent cannot be woken (findings loop F6c):
     * neither its session nor a fresh worker could start. It is not parked again — its
     * claim is released for the operator.
     */
    unwakeable?: string,
  ): Effect.Effect<void, unknown> =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* stores.open(targetId);
        const intent = yield* store.intent(intentId);
        if (
          intent === undefined ||
          intent.status !== "claimed" ||
          intent.claimedByAttemptId === null
        )
          return;
        const attempt = yield* store.loadAttempt(
          intent.claimedByAttemptId,
          targetId,
        );
        if (
          attempt === undefined ||
          attempt.status === "running" ||
          attempt.chain_run === null ||
          // The claim it holds must be of its own chain run (fix 3, F2).
          attempt.chain_run !== intent.chainRun
        )
          return;
        const outcomes = yield* store.attemptOutcomes(attempt.id);
        // Its worker's own end (bug-forge C3, `end_attempt`), when it called it.
        const ended = attemptEndOf(attempt);
        /*
         * P. **Parked** (findings loop F6c). Its turn ended while a report of the intent is
         *    still with the triager, the reviewer or — its review failed — the operator, or
         *    is settled with its verdict not yet delivered: the worker is not done, it is
         *    waiting. Its session is ended, so nothing of the harness runs, and **the
         *    intent stays claimed by it**, exactly as a chain attempt holds it between two
         *    workers. No summary is asked and no next worker starts. The verdict's wake
         *    ({@link wake}) hands the claim to a continuing attempt that reopens this
         *    session with the verdict as its first message.
         *
         *    Not an attempt its worker ended (`end_attempt` is refused while its own report
         *    is in flight, so an end means the report is another worker's), not one the
         *    operator stopped — a stop releases the claim, below — and not under a goal
         *    that has ended, where nothing is woken again. Those keep the hold below: the
         *    review goes on, and an acceptance still completes the intent.
         */
        const holding = yield* store.reportHoldingIntent(intentId);
        if (
          holding !== undefined &&
          unwakeable === undefined &&
          ended === undefined &&
          attempt.stopped_at === null &&
          !stopRequested()
        ) {
          const goal = yield* store.loadGoal(intent.goalId);
          if (goal?.status === "running" || goal?.status === "paused") {
            yield* endAttemptSession(attempt);
            const parked = yield* store.parkAttempt({
              intentId,
              attemptId: attempt.id,
              reportId: holding.reportId,
              withOperator: holding.withOperator,
              decided: holding.decided,
            });
            if (parked)
              yield* Effect.logInfo(
                "a worker is parked while its report is in flight; its intent stays claimed",
                {
                  intentId,
                  attemptId: attempt.id,
                  reportId: holding.reportId,
                  state: holding.state,
                },
              );
            return;
          }
        }

        /*
         * 0. A positive nobody has checked yet holds the intent open (findings loop F4): an
         *    outcome is not recorded while a claim of this intent is still with the triager
         *    (running) or could not be checked (triage pending). The attempt's session is
         *    ended and the intent goes back to open under `intent.chain.triage_pending`,
         *    which neither the loop nor Resume moves. Once every such claim is settled —
         *    by a re-triage or by the operator — the claim is given back to this attempt
         *    and this step runs again ({@link afterTriage}), as if the verdict had come in
         *    the call.
         */
        const unchecked = yield* store.uncheckedPositives(intentId);
        // Whether what holds it is the result an attempt ended with (F5 review 1, L1).
        const resultHeld = (yield* store.triagesForIntent(intentId)).some(
          (claim) =>
            claim.subject === "result" &&
            claim.uncheckedAt === null &&
            (claim.status === "running" || claim.status === "pending"),
        );
        const holdForTriage = Effect.gen(function* () {
          /*
           * Its summary is asked for now, while its session is still open: a positive that
           * is dismissed later hands the intent to the next worker, and by then this
           * session is long ended. One that turns out valid never uses it. Not asked of an
           * attempt that gave one with end_attempt, that failed, was stopped or wound down,
           * or whose handoff is already recorded.
           */
          if (
            ended?.summary == null &&
            attempt.handoff_state === null &&
            attempt.status === "succeeded" &&
            attempt.stopped_at === null &&
            attempt.wind_down_at === null &&
            // A parked attempt's session was ended when it was parked (F6c).
            attempt.parked_at === null &&
            // A model a safety filter stopped is not asked for more (round workerfb1).
            seenWorkerRefusal(attempt) === undefined &&
            !stopRequested()
          ) {
            yield* store.recordHandoff(attempt.id, {
              state: "pending",
              summary: null,
              reason: null,
            });
            const attempts = yield* store.attemptsForIntent(intentId);
            const handoff = yield* requestSummary(
              store,
              targetId,
              attempt,
              attempts.findIndex((candidate) => candidate.id === attempt.id) +
                1,
              stopRequested,
            );
            yield* store.recordHandoff(attempt.id, handoff);
            yield* store.recordChainEvent({
              intentId,
              kind: "intent.handoff",
              payload: {
                attemptId: attempt.id,
                index: attempt.chain_index,
                state: handoff.state,
                reason: handoff.reason,
                heldByTriage: true,
              },
            });
          }
          yield* endAttemptSession(attempt);
          yield* store
            .endChain({
              intentId,
              heldBy: attempt.id,
              status: "open",
              kind: TRIAGE_HOLD_KIND,
              payload: {
                chainRun: intent.chainRun,
                index: attempt.chain_index,
                triages: unchecked
                  .filter((each) => !each.report)
                  .map((each) => each.triageId),
                // Reports still under review (findings loop F6b-1).
                ...(unchecked.some((each) => each.report)
                  ? {
                      reports: unchecked
                        .filter((each) => each.report)
                        .map((each) => each.triageId),
                    }
                  : {}),
                // Those of them that could not be checked and wait for the operator
                // (F6b-2 review 1, L4): the history says that, not "Re-triage it".
                ...(unchecked.some((each) => each.withOperator)
                  ? {
                      reportsWithOperator: unchecked
                        .filter((each) => each.withOperator)
                        .map((each) => each.triageId),
                    }
                  : {}),
                observations: unchecked.flatMap((each) =>
                  each.observationId === null ? [] : [each.observationId],
                ),
                // Said in the intent's history as the result, not as a positive (L1).
                ...(resultHeld ? { result: true } : {}),
              },
            })
            .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
          yield* Effect.logInfo(
            "an intent is held open by a positive that has not been checked",
            { intentId, attemptId: attempt.id, unchecked: unchecked.length },
          );
          // Its place under the caps is free again: the loop may start other work.
          yield* announce(signals, {
            _tag: "runEnded",
            targetId,
            goalId: intent.goalId,
            intentId,
          });
        });
        /*
         * A positive verdict whose every positive was dismissed after it was recorded
         * (a re-triage, or the operator's Dismiss) has nothing left to rest on: it does not
         * complete the intent. The chain goes on as for an attempt with no result, and the
         * next worker's handoff says why.
         */
        const claims = yield* store.triagesForAttempt(attempt.id);
        const voided = positiveVerdictVoided({
          endVerdict: ended?.verdict ?? null,
          outcomes,
          dismissed: claims.some(
            (claim) =>
              claim.status === "dismissed" || claim.uncheckedAt !== null,
          ),
          // A positive result the triager or the operator took away after the end
          // (findings loop F5): the verdict rests on it, whatever else stands.
          resultDismissed: claims.some(isDismissedResult),
          // A fact check or a verification is Positive by its end's result alone (F1).
          kind: intent.kind,
          endResult: attempt.end_result,
        });
        /*
         * Its own result is still with the triager, or could not be checked (F5 review 1,
         * F1): the intent is held for that check whatever else is true of the attempt — a
         * Stop that cut the check short, a server that stopped under it. The end the worker
         * gave is on the row (`settleResultTriage` writes it when the check is recorded
         * pending), and what the check comes to decides whether it counts.
         */
        if (
          claims.some(
            (claim) =>
              claim.subject === "result" &&
              claim.uncheckedAt === null &&
              (claim.status === "running" || claim.status === "pending"),
          )
        )
          return yield* holdForTriage;
        /*
         * A report of the intent still under review, or waiting for the operator (findings
         * loop F6b-1), holds it whatever the attempt came to — a worker gone, stopped or
         * wound down while its report was reviewed: the verdict decides whether the intent
         * is confirmed. Once the report settles, the review service tells the chain, the
         * claim goes back to this attempt and this step runs again.
         */
        if (unchecked.some((each) => each.report)) return yield* holdForTriage;
        // A finding intent is confirmed by its accepted report (F6b-1), whether or not its
        // worker ended Positive after it — and whichever attempt of the intent holds the
        // claim now (F6b-2 review 1, M2): the operator may have started another run while
        // the report waited, and the Accept that came later is still the intent's.
        const acceptedReport =
          intent.kind === "finding"
            ? yield* store.acceptedReportOfIntent(intentId)
            : undefined;
        // A summary taken when the hold began stands; the dismissal and its reason are
        // told to the next worker beside it (`handoffFrom`).
        if (
          voided &&
          attempt.handoff_state !== "not_asked" &&
          attempt.handoff_state !== "stored"
        ) {
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason: claims.some((claim) => claim.uncheckedAt !== null)
              ? "it ended Positive, and its positive result could not be checked; the next worker reads the attempt itself"
              : "it ended Positive, and its positive result was dismissed afterwards; the next worker reads the attempt itself",
          });
        }

        // 1. A positive verdict completes the intent at once. A positive observation alone
        //    does only for a worker that never called end_attempt (the fallback, after its
        //    one reminder): with an end, the verdict is what counts.
        if (
          acceptedReport !== undefined ||
          (!voided &&
            (ended?.verdict === "positive" ||
              // Never for a fact check, a verification or a finding (F5 review 1, F1;
              // F6b-1): there a positive observation is knowledge, and only an end's
              // result — a finding's, its accepted report — confirms anything.
              (ended === undefined &&
                unendedOutcomes(intent.kind, outcomes).includes("positive"))))
        ) {
          if (unchecked.length > 0) return yield* holdForTriage;
          // A summary taken while its positive waited for triage is kept (findings loop F4).
          if (attempt.handoff_state !== "stored")
            yield* store.recordHandoff(attempt.id, {
              state: "not_asked",
              summary: null,
              reason:
                acceptedReport !== undefined && ended?.verdict !== "positive"
                  ? acceptedReport.attemptId === attempt.id
                    ? `its report ${acceptedReport.reportId} was accepted, which completed the intent`
                    : `report ${acceptedReport.reportId} of an earlier attempt was accepted, which completed the intent`
                  : ended === undefined
                    ? "it recorded a positive result, which completed the intent"
                    : "it ended the attempt Positive, which completed the intent",
            });
          // Workers before it that failed or were skipped are said, as the end of a
          // chain says them (5a review 4, nit 4): "1 of 2 workers ran; worker 1 failed".
          const coverage = yield* chainCoverage(store, intent);
          yield* complete(
            store,
            intent,
            attempt.id,
            "completed_positive",
            coverage.failed.length + coverage.skipped.length === 0
              ? undefined
              : {
                  ran: coverage.ran - coverage.failed.length,
                  of: (attempt.chain_index ?? 0) + 1,
                  skipped: coverage.skipped,
                  failed: coverage.failed,
                },
            // Its parked worker could not be woken with the acceptance (F6c fix 1, n7).
            unwakeable === undefined || acceptedReport === undefined
              ? undefined
              : { reportId: acceptedReport.reportId, why: unwakeable },
          );
          return;
        }

        /*
         * 1a. A parked attempt that could not be woken (findings loop F6c): its session
         *     would not reopen and no fresh worker could start either. An accepted report
         *     has completed the intent above. Any other verdict is left for the operator:
         *     the claim is released as a stop releases it, the verdict stays owed, and the
         *     worker the operator starts next gets it with its first message.
         */
        if (unwakeable !== undefined) {
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason: `it was parked on its report and could not be woken ${inBrackets(unwakeable)}; the next worker reads the attempt itself`,
          });
          yield* endAttemptSession(attempt);
          yield* store.endChain({
            intentId,
            heldBy: attempt.id,
            status: "open",
            kind: "intent.chain.paused",
            payload: {
              why: `its worker was parked on its report and could not be woken with the verdict ${inBrackets(unwakeable)}`,
              status: attempt.status,
              unwakeable: true,
            },
          });
          return;
        }

        // Wound down for its own compactions, and its wind-down ran its course (PC): 1b
        // records its answer and the chain goes on. One the server's stop cut off is not
        // handed on — what it had in flight is unknown — and pauses like any other (2.).
        const handedOff =
          attempt.wind_down_at !== null &&
          attempt.stopped_at === null &&
          attempt.wind_down_why === "compactions" &&
          !windDownCutOff(windDownEndOfRow(attempt));

        /*
         * 1c. Whether its model refused part of the test (round workerfb1), before anything
         *     is made of what it did not find: the handoff says it, and its Negative or
         *     Inconclusive then counts for nothing. Its row keeps the answer, so a step run
         *     again after a restart asks only where there is none.
         */
        const check =
          wasCutShort(attempt) || (attempt.wind_down_at !== null && !handedOff)
            ? null
            : yield* lookAtWorker(
                store,
                attempt,
                (yield* store.goalSettings(intent.goalId)).settings
                  .fallbackWorker !== null,
                stopRequested,
              );
        if (check === "stopped") {
          // The summary its own end carries stays; nobody else can be asked for one now.
          if (ended?.summary != null)
            yield* store.recordHandoff(attempt.id, {
              state: "stored",
              summary: ended.summary,
              reason: null,
            });
          yield* pauseStopped(
            store,
            intentId,
            attempt,
            ended?.summary != null
              ? undefined
              : "while its run was read for a refusal",
          );
          return;
        }
        const refused = isRefused(check);
        /*
         * It ended inconclusive because a constraint stands in the way (ST3c, item 13): the
         * chain ends here. Every later worker of the intent gets the same constraints and
         * would meet the same rule; the intent takes its outcome now, and the planner may
         * ask again once the constraint is retired. Not when its model was found to have
         * refused: the constraint is then only what it said.
         */
        const prohibitedBy =
          !refused &&
          ended?.verdict === "inconclusive" &&
          ended.inconclusiveReason === "constraint_prohibited"
            ? (ended.constraint?.id ?? "")
            : undefined;
        /*
         * The look takes a while, and the operator may have suggested a worker or changed the
         * goal's workers meanwhile: what follows is decided from how both stand now.
         */
        const now = yield* store.intent(intentId);
        if (now === undefined) return;
        const workers = (yield* store.goalSettings(now.goalId)).settings;
        const chainNow = effectiveChain(
          now,
          workers.defaultWorker,
          workers.fallbackWorker,
        );
        const plannerStopped =
          attempt.stopped_at !== null && attempt.stopped_by === "planner";
        /** A stop, or an attempt nobody can say finished: the chain does not advance (2.). */
        const cutOff =
          !plannerStopped &&
          !handedOff &&
          (attempt.stopped_at !== null ||
            attempt.status === "interrupted" ||
            attempt.status === "uncertain");
        /** It pauses here, a stop or its goal's pause: the fallback's turn has not come. */
        const pausesHere =
          (cutOff && (attempt.stopped_at !== null || ended?.verdict == null)) ||
          (attempt.wind_down_at !== null &&
            attempt.stopped_at === null &&
            !handedOff &&
            ended?.verdict == null);
        /** Who runs next: past a fallback worker that is not needed. */
        const following = (attempt.chain_index ?? 0) + 1;
        const next =
          prohibitedBy !== undefined
            ? chainNow.length
            : pausesHere
              ? following
              : yield* pastFallback(store, now, chainNow, following);
        // 1b. Its goal's wind-down asked it to wrap up (slice 6d): a paused-stop. The chain
        //     does not advance and the intent is not completed: it goes back to open, keeping
        //     its place, and the attempt's answer to the request is its handoff for the one
        //     that resumes it. An operator's own Stop during the wind-down is a stop (2.).
        if (
          attempt.wind_down_at !== null &&
          attempt.stopped_at === null &&
          (handedOff || attempt.wind_down_why !== "compactions")
        ) {
          // A verdict given while it wound down (bug-forge C3) is the attempt's result: the
          // chain is held at the next worker, or, after the last, the intent reaches its
          // outcome. Without one it is a paused-stop, as before.
          if (ended?.verdict != null && next >= chainNow.length) {
            if (unchecked.length > 0) return yield* holdForTriage;
            yield* store.recordHandoff(attempt.id, {
              state: "stored",
              summary: ended.summary,
              reason: null,
            });
            yield* endAttemptSession(attempt);
            yield* finish(
              store,
              now,
              attempt.id,
              attempt.chain_run,
              prohibitedBy,
            );
            return;
          }
          if (!handedOff) {
            yield* windDownHandoff(store, now, attempt);
            return;
          }
          /*
           * Wound down for its compactions (findings loop PC), not for its goal: the
           * attempt was asked to hand off so the next worker starts in a fresh
           * conversation, so the chain goes on exactly as it does after a worker that
           * ended inconclusive — the next worker is handed its answer, or, after the last,
           * the chain ends under the usual rules. Nothing holds the intent in place: a
           * Resume would reopen the very session that was too long.
           */
          const handoff = yield* recordWindDownAnswer(store, attempt);
          yield* store.recordChainEvent({
            intentId,
            kind: "intent.handoff",
            payload: {
              attemptId: attempt.id,
              index: attempt.chain_index,
              state: handoff.state,
              reason: handoff.reason,
              from: "compactions",
              forceStopped: attempt.force_stopped_at !== null,
            },
          });
        }

        // 2a. A planner round stopped it (slice 6c): no summary is asked, and the chain
        //     moves on — to the next worker, which is handed the stop message, or, after the
        //     last, to the intent's outcome under the usual rules.
        // 2. A stop, or an attempt nobody can say finished, does not advance the chain. (An
        //    attempt its worker ended with a verdict is settled `succeeded`, live and by the
        //    startup sweep alike — bug-forge C3 fix 1, M1 and L1 — so it does not come here.)
        if (cutOff) {
          const why =
            attempt.stopped_at !== null
              ? "stopped by the operator"
              : attempt.status === "uncertain"
                ? "the attempt's outcome is uncertain"
                : "the server stopped while it ran";
          yield* store.recordHandoff(
            attempt.id,
            ended?.summary != null
              ? { state: "stored", summary: ended.summary, reason: null }
              : {
                  state: "not_asked",
                  summary: null,
                  reason: `${why}; the next worker reads the attempt itself`,
                },
          );
          /*
           * Its session is ended **before** the intent is open again (bug-forge C4 fix 1, L1):
           * an attempt cut off without a verdict may be resumed by reopening this very session,
           * and a Resume taken while this process still ends it would open a second process
           * on one conversation. The wind-down's handoff ends its session first for the same
           * reason.
           */
          yield* endAttemptSession(attempt);
          yield* store.endChain({
            intentId,
            heldBy: attempt.id,
            status: "open",
            kind: "intent.chain.paused",
            payload: {
              why,
              status: attempt.status,
              stopReason: attempt.stop_reason,
            },
          });
          return;
        }

        if (plannerStopped && attempt.handoff_state === null) {
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason: `stopped by the planner ${inBrackets(attempt.stop_reason ?? "no reason")}; the next worker is given its stop message`,
          });
        }

        // 3. The last worker ended — or one a constraint stopped (ST3c, item 13), or every
        //    worker after it is a fallback nobody needs.
        if (next >= chainNow.length) {
          if (unchecked.length > 0) return yield* holdForTriage;
          if (!plannerStopped && !voided && !handedOff)
            yield* store.recordHandoff(
              attempt.id,
              ended?.summary != null
                ? { state: "stored", summary: ended.summary, reason: null }
                : {
                    state: "not_asked",
                    summary: null,
                    reason: "it was the intent's last worker",
                  },
            );
          yield* endAttemptSession(attempt);
          yield* finish(
            store,
            now,
            attempt.id,
            attempt.chain_run,
            prohibitedBy,
          );
          return;
        }

        // 4. The handoff, then the next worker.
        if (plannerStopped || voided || handedOff) {
          // Recorded above: the stop message, why its positive no longer stands, or its
          // answer to the wind-down its compactions brought on.
        } else if (attempt.status === "failed") {
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason: `the attempt failed: ${attempt.failure ?? "the harness reported it failed"}`,
          });
          yield* store.recordChainEvent({
            intentId,
            kind: "intent.worker_failed",
            payload: {
              attemptId: attempt.id,
              index: attempt.chain_index,
              reason: attempt.failure,
            },
          });
        } else if (
          ended?.summary != null &&
          attempt.handoff_state !== "stored"
        ) {
          // Its own end carries the summary (bug-forge C3): nothing is asked of it.
          yield* store.recordHandoff(attempt.id, {
            state: "stored",
            summary: ended.summary,
            reason: null,
          });
          yield* store.recordChainEvent({
            intentId,
            kind: "intent.handoff",
            payload: {
              attemptId: attempt.id,
              index: attempt.chain_index,
              state: "stored",
              reason: null,
              from: "end_attempt",
            },
          });
        } else if (refused && attempt.handoff_state !== "stored") {
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason:
              "its model refused part of the test; the next worker reads the attempt itself",
          });
        } else if (
          attempt.parked_at !== null &&
          (attempt.handoff_state === null ||
            attempt.handoff_state === "pending")
        ) {
          // Its session ended when it was parked, and the report it waited for is unchecked
          // (round yolo1): no verdict will wake it, and there is nobody to ask for a summary.
          yield* store.recordHandoff(attempt.id, {
            state: "not_asked",
            summary: null,
            reason:
              "it was parked on a report that bit could not check; the next worker reads the attempt itself",
          });
        } else if (
          attempt.handoff_state === null ||
          attempt.handoff_state === "pending"
        ) {
          if (stopRequested()) {
            yield* pauseStopped(store, intentId, attempt, "before it wrote it");
            return;
          }
          yield* store.recordHandoff(attempt.id, {
            state: "pending",
            summary: null,
            reason: null,
          });
          const attempts = yield* store.attemptsForIntent(intentId);
          const number =
            attempts.findIndex((candidate) => candidate.id === attempt.id) + 1;
          const handoff = yield* requestSummary(
            store,
            targetId,
            attempt,
            number,
            stopRequested,
          );
          yield* store.recordHandoff(attempt.id, handoff);
          yield* store.recordChainEvent({
            intentId,
            kind: "intent.handoff",
            payload: {
              attemptId: attempt.id,
              index: attempt.chain_index,
              state: handoff.state,
              reason: handoff.reason,
            },
          });
        }
        if (stopRequested()) {
          yield* pauseStopped(store, intentId, attempt, undefined);
          return;
        }
        yield* endAttemptSession(attempt);

        const settled =
          (yield* store.loadAttempt(attempt.id, targetId)) ?? attempt;
        const handoff = yield* handoffFrom(store, now, settled);
        yield* startFrom(store, now, {
          from: next,
          chainLength: chainNow.length,
          handoff,
          placement,
          heldBy: attempt.id,
          resumedFrom: null,
        });
      }),
    );

  /**
   * Stores a wound-down attempt's answer to the wind-down request as its handoff summary, or
   * why there is none (slice 6d): the summary its `end_attempt` carried, else what it wrote
   * after the request. Answers what is on record. One already stored is left as it is.
   */
  const recordWindDownAnswer = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    attempt: AttemptRow,
  ) {
    const end = windDownEndOfRow(attempt);
    const ended = attemptEndOf(attempt);
    if (attempt.handoff_state === "stored")
      return { state: "stored" as const, reason: null };
    if (ended?.summary != null) {
      // Its end_attempt carried the summary (bug-forge C3): that is the handoff.
      yield* store.recordHandoff(attempt.id, {
        state: "stored",
        summary: ended.summary,
        reason: null,
      });
      return { state: "stored" as const, reason: null };
    }
    const entries = yield* readMessages(attempt);
    // An answer after the request counts however the run ended; a run cut off before it
    // answered is said to be, never "answered with nothing" (bug-forge B fix 1, M1).
    const summary = entries === undefined ? "" : summaryAfterWindDown(entries);
    const handoff =
      summary !== ""
        ? { state: "stored" as const, summary, reason: null }
        : {
            state: "missing" as const,
            summary: null,
            reason: missingWindDownAnswer(end, entries === undefined, attempt),
          };
    yield* store.recordHandoff(attempt.id, handoff);
    return { state: handoff.state, reason: handoff.reason };
  });

  /**
   * A wound-down attempt's chain step (slice 6d): its answer to the wind-down request is
   * stored as its handoff summary — or why there is none — its session is ended, and the
   * intent goes back to open with `intent.chain.wound_down`, which names the attempt and the
   * worker to resume from. The goal loop resumes it with the "Resume after pause" brief once
   * the goal runs again; Resume in another worker… does the same by hand.
   */
  const windDownHandoff = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    attempt: AttemptRow,
  ) {
    const end = windDownEndOfRow(attempt);
    const ended = attemptEndOf(attempt);
    yield* recordWindDownAnswer(store, attempt);
    yield* endAttemptSession(attempt);
    yield* store
      .endChain({
        intentId: intent.intentId,
        heldBy: attempt.id,
        status: "open",
        kind: "intent.chain.wound_down",
        payload: {
          why: attempt.wind_down_why,
          resumeFrom: attempt.id,
          // A verdict it gave while winding down (bug-forge C3) settled its own turn in the
          // chain: the resume goes on with the next worker. Without one, the same worker.
          workerIndex:
            (attempt.chain_index ?? 0) + (ended?.verdict != null ? 1 : 0),
          woundDown: true,
          ...(ended === undefined ? {} : { verdict: ended.verdict }),
          forceStopped: attempt.force_stopped_at !== null,
          // How its run ended (bug-forge B fix 1): what the history line says.
          end,
          refused: attempt.wind_down_refused !== null,
          status: attempt.status,
        },
      })
      .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
    yield* Effect.logInfo(
      "a wound-down attempt's intent went back to open, keeping its place in the chain",
      {
        intentId: intent.intentId,
        attemptId: attempt.id,
        forceStopped: attempt.force_stopped_at !== null,
        end,
      },
    );
  });

  /**
   * Starts the chain's next worker from `from`, skipping each one that cannot start (its
   * reason recorded), and completes the intent when none is left.
   */
  const startFrom = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    next: {
      readonly from: number;
      readonly chainLength: number;
      readonly handoff: HandoffSource;
      readonly placement: Placement;
      readonly heldBy: string;
      readonly resumedFrom: string | null;
    },
  ) {
    const settings = yield* store.goalSettings(intent.goalId);
    const chain = effectiveChain(
      intent,
      settings.settings.defaultWorker,
      settings.settings.fallbackWorker,
    );
    // The chain run this step drives (fix 3, F2): every claim it acts on must still be its.
    const chainRun = intent.chainRun;
    for (let index = next.from; index < next.chainLength; index += 1) {
      const current = yield* store.intent(intent.intentId);
      if (current === undefined) return;
      // The claim stays with the chain between workers (a refused start hands it straight
      // back), so it is ours only while the attempt we hold it by still has it, in our run.
      // Anything else — a stop and a Resume, a Reject, another run — is not ours to drive.
      if (
        current.status !== "claimed" ||
        current.claimedByAttemptId !== next.heldBy ||
        current.chainRun !== chainRun
      )
        return;
      // The fallback's turn, decided from how the workers before it ended.
      const turn =
        chain[index]?.from === "fallback"
          ? yield* fallbackTurnAt(store, current, chain, index)
          : undefined;
      if (turn?.runs === false) {
        yield* recordTurn(store, current, index, turn);
        continue;
      }
      const mode: ClaimMode = { _tag: "handover", from: next.heldBy, index };
      const started = yield* Effect.result(
        begin(
          {
            targetId: intent.targetId,
            intentId: intent.intentId,
            workspace: next.placement.workspace,
            title: next.placement.title,
            targetFolder: next.placement.targetFolder,
          },
          {
            mode,
            handoff: next.handoff,
            resumedFrom: next.resumedFrom ?? undefined,
            handBackTo: next.heldBy,
          },
        ),
      );
      if (started._tag === "Success") {
        if (turn !== undefined) yield* recordTurn(store, current, index, turn);
        return;
      }
      const refusal = started.failure;
      if (!isWorkersOwnFailure(refusal)) {
        // Nothing about this worker: the goal, the server. The chain pauses —
        // never an outcome on the workers that did run (fix 1, H2).
        yield* pauseChain(store, intent, refusal, {
          index,
          harness: chain[index]?.pill.harness ?? null,
        });
        return;
      }
      yield* Effect.logWarning(
        "a chain worker could not start; it is skipped and the next one is tried",
        {
          intentId: intent.intentId,
          index,
          reason: refusal.reason,
          detail: refusal.detail,
        },
      );
      yield* store.recordChainEvent({
        intentId: intent.intentId,
        kind: "intent.worker_skipped",
        payload: { index, reason: refusal.detail, chainRun: current.chainRun },
      });
    }
    const after = yield* store.intent(intent.intentId);
    if (after === undefined) return;
    yield* finish(store, after, next.heldBy, chainRun);
  });

  /**
   * A chain the next worker could not join for a reason that is not the worker's (fix 1,
   * H2): the intent goes back to open with the reason in its history, worded from the
   * goal's state — a paused goal's chain is resumed with Resume in another worker…; an ended
   * goal's keeps no outcome. While this server stops, nothing is written: the next start's
   * sweep finds the chain where it is.
   */
  const pauseChain = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    refusal: RunRefused,
    /** The worker that could not start: its number and its harness, as the chain names it. */
    worker?: { readonly index: number; readonly harness: string | null },
  ) {
    if (closing) return;
    const current = yield* store.intent(intent.intentId);
    if (current === undefined) return;
    if (current.status !== "claimed" && current.status !== "open") return;
    const goal = yield* store.loadGoal(intent.goalId);
    const goalStatus = goal?.status ?? "running";
    const ended = goalStatus !== "running" && goalStatus !== "paused";
    const why =
      refusal.reason === "goal_not_active"
        ? ended
          ? "the goal ended"
          : "the goal is paused"
        : refusal.reason === "stopped"
          ? `stopped by the operator while worker ${String((worker?.index ?? 0) + 1)} started`
          : refusal.reason === "harness_unreachable"
            ? `the harness ${worker?.harness ?? "this server's default"} could not be reached, so worker ${String((worker?.index ?? 0) + 1)} could not start ${inBrackets(refusal.detail)}`
            : `the next worker could not start: ${refusal.detail}`;
    yield* Effect.logInfo("a worker chain paused", {
      intentId: intent.intentId,
      reason: refusal.reason,
      why,
    });
    // The goal was paused while the chain moved on (slice 6d): the worker that finished
    // counts as usual, and its next worker is held until the goal runs again — then the loop
    // resumes the intent from here, with the "Resume after pause" brief.
    const heldBy =
      current.status === "claimed" ? current.claimedByAttemptId : null;
    if (
      (refusal.reason === "goal_not_active" || refusal.reason === "stopped") &&
      goalStatus === "paused" &&
      heldBy !== null &&
      worker !== undefined
    ) {
      yield* store
        .endChain({
          intentId: intent.intentId,
          heldBy,
          status: "open",
          kind: "intent.chain.wound_down",
          payload: {
            why: "paused",
            resumeFrom: heldBy,
            workerIndex: worker.index,
            woundDown: false,
            goalEnded: false,
          },
        })
        .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
      return;
    }
    yield* store
      .endChain({
        intentId: intent.intentId,
        heldBy,
        status: "open",
        kind: "intent.chain.paused",
        payload: {
          why,
          goalEnded: ended,
          refusal: refusal.reason,
          ...(refusal.reason === "harness_unreachable"
            ? { harness: worker?.harness ?? null }
            : {}),
        },
      })
      .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
  });

  /**
   * The chain ran out of workers: the intent completes with the outcome derived from the
   * observations this chain run recorded — or goes back to open when it recorded none.
   */
  /**
   * How much of an intent's current chain run ran (fix 2, M-1; 5a review 4, nit 4): how many
   * of its workers started an attempt, which of those failed every attempt (not a result),
   * and which were skipped, each with its reason.
   */
  const chainCoverage = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
  ) {
    const attempts = yield* store.attemptsForIntent(intent.intentId);
    const runRows = attempts.filter(
      (row) =>
        row.chain_run === intent.chainRun &&
        row.chain_index !== null &&
        row.start_refusal === null,
    );
    const ran = new Set(runRows.map((row) => row.chain_index)).size;
    // Workers every attempt of which failed in this chain run (5a review 4, nit 4): not a
    // result, so the completed line counts them out, as it does skipped ones.
    const failed = [...new Set(runRows.map((row) => row.chain_index))]
      .filter((index): index is number => index !== null)
      .filter((index) =>
        runRows
          .filter((row) => row.chain_index === index)
          .every((row) => row.status === "failed"),
      )
      .map((index) => ({
        index,
        reason:
          runRows.filter((row) => row.chain_index === index).at(-1)?.failure ??
          null,
      }));
    const events = yield* store.intentEvents(intent.intentId);
    const skipped = events.flatMap((event) => {
      if (event.kind !== "intent.worker_skipped") return [];
      const payload = event.payload as {
        readonly index?: unknown;
        readonly reason?: unknown;
        readonly chainRun?: unknown;
      };
      return payload.chainRun === intent.chainRun &&
        typeof payload.index === "number" &&
        // A worker that ran in this place later was not skipped.
        !runRows.some((row) => row.chain_index === payload.index)
        ? [
            {
              index: payload.index,
              reason:
                typeof payload.reason === "string" ? payload.reason : null,
            },
          ]
        : [];
    });
    return { ran, failed, skipped };
  });

  const finish = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    /** The attempt that holds the claim; `null` for a chain its goal's pause left open. */
    heldBy: string | null,
    /** The chain run that reached its end (fix 3, F2). */
    chainRun: number,
    /**
     * The constraint that ended the chain early (ST3c, item 13): its worker ended
     * inconclusive `constraint_prohibited` citing it. `""` when it cited none.
     */
    prohibitedBy?: string,
  ) {
    // Only the chain run that holds the claim ends it (fix 3, F2): a claim that moved on —
    // to another run, another attempt — is not this step's to settle.
    if (
      intent.status !== (heldBy === null ? "open" : "claimed") ||
      intent.claimedByAttemptId !== heldBy ||
      intent.chainRun !== chainRun
    ) {
      yield* Effect.logWarning(
        "a chain's end found its claim held by something else; it leaves the intent as it is",
        {
          intentId: intent.intentId,
          heldBy,
          chainRun,
          now: {
            status: intent.status,
            claimedBy: intent.claimedByAttemptId,
            chainRun: intent.chainRun,
          },
        },
      );
      return;
    }
    // Which of the chain's workers ran an attempt in this chain run, and which were skipped
    // (fix 2, M-1): an outcome needs at least one that ran, and a partial chain says so.
    const settings = yield* store.goalSettings(intent.goalId);
    const { ran, failed, skipped } = yield* chainCoverage(store, intent);
    // A fallback worker nobody needed is no worker that did not run.
    const chain = effectiveChain(
      intent,
      settings.settings.defaultWorker,
      settings.settings.fallbackWorker,
    ).filter(
      (worker, index) =>
        worker.from !== "fallback" ||
        intent.fallbackRan !== null ||
        skipped.some((each) => each.index === index),
    );
    if (ran === 0) {
      yield* store
        .endChain({
          intentId: intent.intentId,
          heldBy,
          status: "open",
          kind: "intent.chain.none_ran",
          payload: { chainRun: intent.chainRun, skipped },
        })
        .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
      yield* endIntentSessions(store, intent.intentId);
      return;
    }
    const outcomes = yield* store.chainRunOutcomes(
      intent.intentId,
      intent.chainRun,
    );
    const status = deriveIntentOutcome(
      outcomes.filter(
        (outcome): outcome is ObservationOutcome =>
          outcome === "positive" ||
          outcome === "negative" ||
          outcome === "inconclusive",
      ),
    );
    // Nothing that counts is left, and a model refused (round workerfb1): the intent goes
    // back to open under an event of its own, which names who refused and why.
    const refused =
      status === null
        ? (yield* store.attemptsForIntent(intent.intentId)).flatMap((row) => {
            const each =
              row.chain_run === chainRun ? refusedWorkerOf(row) : null;
            return each === null ? [] : [each];
          })
        : [];
    if (refused.length > 0) {
      yield* store
        .endChain({
          intentId: intent.intentId,
          heldBy,
          status: "open",
          kind: CHAIN_REFUSED_KIND,
          payload: { chainRun: intent.chainRun, refused },
        })
        .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
      yield* endIntentSessions(store, intent.intentId);
      return;
    }
    if (status === null) {
      // No observation, yet not nothing (F6c fix 1, n4): a report of the intent was
      // returned or dismissed and no worker took the verdict up. The history says that.
      const standing = yield* store
        .standingVerdictOfIntent(intent.intentId)
        .pipe(Effect.orElseSucceed(() => undefined));
      yield* store
        .endChain({
          intentId: intent.intentId,
          heldBy,
          status: "open",
          kind: "intent.chain.no_result",
          payload: {
            chainRun: intent.chainRun,
            ...(standing === undefined
              ? {}
              : { reportId: standing.reportId, verdict: standing.verdict }),
          },
        })
        .pipe(Effect.catchTag("ChainStepRefused", () => Effect.void));
      yield* endIntentSessions(store, intent.intentId);
      return;
    }
    // Beside an Inconclusive that counts, a Negative outcome is the fallback worker's doing.
    const overruled =
      status === "completed_negative" &&
      (yield* store.attemptsForIntent(intent.intentId)).some(
        (row) =>
          row.chain_run === chainRun &&
          row.end_verdict === "inconclusive" &&
          !isRefused(row.checked),
      );
    yield* complete(store, intent, heldBy, status, {
      ...(overruled ? { settledByFallback: true as const } : {}),
      ran: ran - failed.length,
      of: chain.length,
      skipped,
      failed,
      ...(prohibitedBy === undefined
        ? {}
        : { constraintProhibited: prohibitedBy }),
    });
  });

  /** Records an outcome, then ends every worker session of the intent and revokes its grants. */
  const complete = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    heldBy: string | null,
    status: IntentOutcomeStatus,
    /** How much of the chain ran (fix 2, M-1), when it ran out of workers. */
    coverage?: {
      readonly ran: number;
      readonly of: number;
      readonly skipped: readonly {
        readonly index: number;
        readonly reason: string | null;
      }[];
      /** Workers that started and failed (nit 4): counted out of `ran`. */
      readonly failed?: readonly {
        readonly index: number;
        readonly reason: string | null;
      }[];
      /** The constraint that ended the chain before its last worker (ST3c, item 13). */
      readonly constraintProhibited?: string;
      /** The fallback worker's No outweighed an earlier worker's Inconclusive. */
      readonly settledByFallback?: true;
    },
    /**
     * Its parked worker was owed the verdict on this accepted report and could not be woken
     * (F6c fix 1, n7): the acceptance completes the intent all the same, and the history
     * says that nobody was told, and why.
     */
    notWoken?: { readonly reportId: string; readonly why: string },
  ) {
    const done = yield* Effect.result(
      store.endChain({
        intentId: intent.intentId,
        heldBy,
        status,
        kind: "intent.completed",
        payload: {
          outcome: status,
          chainRun: intent.chainRun,
          ...(coverage === undefined ? {} : coverage),
          ...(notWoken === undefined ? {} : { notWoken }),
        },
      }),
    );
    if (done._tag === "Failure") {
      yield* Effect.logWarning("an intent's outcome could not be recorded", {
        intentId: intent.intentId,
        status,
        detail: String(done.failure),
      });
      return;
    }
    yield* endIntentSessions(store, intent.intentId);
    yield* Effect.logInfo("an intent completed", {
      intentId: intent.intentId,
      outcome: status,
    });
    // An intent reaching an outcome is a round trigger for its goal's loop (slice 6c).
    yield* announce(signals, {
      _tag: "intentCompleted",
      targetId: intent.targetId,
      goalId: intent.goalId,
      intentId: intent.intentId,
      outcome: status,
    });
  });

  /* ── The service ──────────────────────────────────────────────────────── */

  /**
   * An operator's claim on an intent, under its chain's lock (fix 3, F2): Run this intent,
   * Resume in another worker… and a continuation never interleave with a chain step. The
   * lock is not waited for — a chain step holds it while a summary is written — so a claim
   * that finds it held is refused at once, and changes nothing.
   */
  const operatorClaim = <A>(
    intentId: string,
    claim: Effect.Effect<A, RunRefused>,
  ): Effect.Effect<A, RunRefused> =>
    Effect.flatMap(
      chainLock(intentId).withPermitsIfAvailable(1)(claim),
      (taken) =>
        Option.isSome(taken)
          ? Effect.succeed(taken.value)
          : Effect.fail(
              new RunRefused({
                reason: "intent_not_open",
                detail: handoverDetail(intentId),
              }),
            ),
    );

  const start: RunSupervisor["Service"]["start"] = Effect.fn(
    "RunSupervisor.start",
  )(function* (input) {
    // "Run this intent": a new chain run, from its first worker.
    return yield* operatorClaim(
      input.intentId,
      Effect.gen(function* () {
        const first = yield* Effect.result(
          begin(input, { mode: { _tag: "new_run", index: 0 } }),
        );
        if (first._tag === "Success") return first.success;
        // Worker 1 cannot start: with a fallback worker set, the workers after it are tried
        // as they are between two workers (round workerfb1). Never past the operator's pick.
        if (
          !isWorkersOwnFailure(first.failure) ||
          input.instanceId !== undefined
        )
          return yield* first.failure;
        return yield* startPastFirst(input, first.failure);
      }),
    );
  });

  /**
   * Starts an intent's chain at the first worker after worker 1 that can start, the fallback
   * included, when the goal names one. Refused as worker 1 was when none can: the intent then
   * stays as it was, and the goal loop tries again.
   */
  const startPastFirst = Effect.fnUntraced(function* (
    input: RunInput,
    refusal: RunRefused,
  ) {
    const skipped: { readonly index: number; readonly reason: string }[] = [
      { index: 0, reason: refusal.detail },
    ];
    const read = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* stores.open(input.targetId);
        const intent = yield* store.intent(input.intentId);
        if (intent === undefined) return undefined;
        const { settings } = yield* store.goalSettings(intent.goalId);
        return settings.fallbackWorker === null
          ? undefined
          : effectiveChain(
              // A new run: whatever ran as the fallback before belongs to an earlier one.
              { ...intent, fallbackRan: null },
              settings.defaultWorker,
              settings.fallbackWorker,
            );
      }),
    ).pipe(Effect.mapError(refuse));
    for (let index = 1; index < (read?.length ?? 0); index += 1) {
      const started = yield* Effect.result(
        begin(input, {
          mode: { _tag: "new_run", index },
          couldNotStart: skipped.map((each) => each.index),
        }),
      );
      if (started._tag === "Failure") {
        if (!isWorkersOwnFailure(started.failure))
          return yield* started.failure;
        skipped.push({ index, reason: started.failure.detail });
        continue;
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* stores.open(input.targetId);
          const intent = yield* store.intent(input.intentId);
          if (intent === undefined) return;
          for (const each of skipped)
            yield* store.recordChainEvent({
              intentId: input.intentId,
              kind: "intent.worker_skipped",
              payload: { ...each, chainRun: intent.chainRun },
            });
          if (read?.[index]?.from === "fallback")
            yield* recordTurn(
              store,
              intent,
              index,
              fallbackTurn([{ _tag: "not_started" }], undefined),
            );
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "the workers that could not start before this one could not be recorded",
            { intentId: input.intentId, cause },
          ),
        ),
      );
      return started.success;
    }
    return yield* refusal;
  });

  const continueAttempt: RunSupervisor["Service"]["continueAttempt"] =
    Effect.fn("RunSupervisor.continueAttempt")(function* (input) {
      const row = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            store.loadAttempt(input.replacesAttemptId, input.targetId),
          ),
        ),
      );
      if (row._tag === "Failure") return yield* refuse(row.failure);
      const attempt = row.success;
      if (attempt === undefined) {
        return yield* new RunRefused({
          reason: "unknown_attempt",
          detail: `no attempt ${input.replacesAttemptId} is recorded in target ${input.targetId}, so there is nothing to carry on from`,
        });
      }
      if (attempt.status === "running") {
        return yield* new RunRefused({
          reason: "store_unavailable",
          detail: `attempt ${input.replacesAttemptId} still says 'running', so it has not been reconciled yet; nothing is continued under it until the sweep has asked the harness what became of it`,
        });
      }
      // The same worker carried on: it keeps the predecessor's place in the chain.
      return yield* begin(
        {
          targetId: input.targetId,
          intentId: attempt.intent_id,
          workspace: input.workspace,
          targetFolder: input.targetFolder,
          title: input.title,
        },
        {
          mode: { _tag: "continue", index: attempt.chain_index ?? 0 },
          continuation: {
            replacesAttemptId: input.replacesAttemptId,
            note: input.note,
          },
        },
      );
    });

  /**
   * Whether the fallback worker at `index` runs when the intent is resumed there: decided as
   * between two workers when the goal's pause held it before it started, and always when the
   * operator picked it. `undefined` for an ordinary worker, or one that ran there already.
   */
  const turnOnResume = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    intent: StoredIntent,
    attempts: readonly AttemptRow[],
    index: number,
    heldByPause: boolean,
  ) {
    if (
      attempts.some(
        (row) =>
          row.chain_run === intent.chainRun &&
          row.chain_index === index &&
          row.start_refusal === null,
      )
    )
      return undefined;
    const { settings } = yield* store.goalSettings(intent.goalId);
    const chain = effectiveChain(
      intent,
      settings.defaultWorker,
      settings.fallbackWorker,
    );
    const worker = chain[index];
    if (worker === undefined)
      return heldByPause
        ? { runs: false, why: "the goal names no fallback worker any more" }
        : undefined;
    if (worker.from !== "fallback") return undefined;
    return heldByPause
      ? yield* fallbackTurnAt(store, intent, chain, index)
      : { runs: true, why: "the operator started it" };
  });

  const resume: RunSupervisor["Service"]["resume"] = Effect.fn(
    "RunSupervisor.resume",
  )(function* (input) {
    const read = yield* Effect.result(
      Effect.scoped(
        Effect.flatMap(stores.open(input.targetId), (store) =>
          Effect.all({
            intent: store.intent(input.intentId),
            attempt: store.loadAttempt(input.fromAttemptId, input.targetId),
          }),
        ),
      ),
    );
    if (read._tag === "Failure") return yield* refuse(read.failure);
    const { intent, attempt } = read.success;
    if (intent === undefined) {
      return yield* new RunRefused({
        reason: "intent_not_found",
        detail: `no intent ${input.intentId} in target ${input.targetId}`,
      });
    }
    if (intent.status !== "open") {
      // Claimed by a chain that is moving to its next worker (5a review 4, nit 1): said as
      // Run says it, rather than as an intent someone else holds.
      const free = yield* chainLock(input.intentId).withPermitsIfAvailable(1)(
        Effect.void,
      );
      if (intent.status === "claimed" && Option.isNone(free)) {
        return yield* new RunRefused({
          reason: "intent_not_open",
          detail: handoverDetail(input.intentId),
        });
      }
      // Held by a parked worker (findings loop F6c): said as Run says it.
      const holder =
        intent.status === "claimed" && intent.claimedByAttemptId !== null
          ? yield* Effect.scoped(
              Effect.flatMap(stores.open(input.targetId), (store) =>
                store.loadAttempt(
                  intent.claimedByAttemptId ?? "",
                  input.targetId,
                ),
              ),
            ).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      if (holder !== undefined && isParkedNow(holder, intent))
        return yield* new RunRefused({
          reason: "intent_not_open",
          detail: `intent ${input.intentId} cannot be resumed in another worker: ${parkedClaimWords(holder.id)}`,
        });
      return yield* new RunRefused({
        reason: "intent_not_open",
        detail: `intent ${input.intentId} is ${intent.status}; Resume in another worker… continues an open intent whose worker was stopped or ended uncertain`,
      });
    }
    if (
      attempt === undefined ||
      attempt.intent_id !== input.intentId ||
      attempt.status === "running"
    ) {
      return yield* new RunRefused({
        reason: "unknown_attempt",
        detail: `attempt ${input.fromAttemptId} is not a settled attempt of intent ${input.intentId}`,
      });
    }
    const { handoff, held, attempts } = yield* Effect.scoped(
      Effect.flatMap(stores.open(input.targetId), (store) =>
        Effect.all({
          handoff: handoffFrom(store, intent, attempt),
          held: store.pauseHeld(input.intentId),
          attempts: store.attemptsForIntent(input.intentId),
        }),
      ),
    ).pipe(Effect.mapError(refuse));
    /*
     * Its harness session may be reopened (bug-forge C4) when it ended without a verdict
     * because of an interruption, and no later attempt holds that session now — one that
     * reopened it and ran owns it from then on. `begin` decides the rest: the same chain
     * worker, definition and instance, and a session the harness still holds in its folder.
     */
    const reopenFrom =
      sessionResumable(attempt) &&
      !attempts.some(
        (other) =>
          other.id !== attempt.id &&
          other.harness_session_id === attempt.harness_session_id &&
          other.start_refusal === null &&
          other.started_at >= attempt.started_at,
      )
        ? attempt
        : undefined;
    const afterPause = held?.resumeFrom === input.fromAttemptId;
    /*
     * The pause held the chain before its fallback worker, or before a worker the chain no
     * longer has (round workerfb1): the settings, or what is known of the workers before it,
     * may have changed meanwhile. Its turn is decided now, and when nobody is left to run
     * the chain ends with what it has.
     */
    const turn = yield* Effect.scoped(
      Effect.flatMap(stores.open(input.targetId), (store) =>
        turnOnResume(
          store,
          intent,
          attempts,
          input.workerIndex,
          afterPause && held?.workerIndex === input.workerIndex,
        ),
      ),
    ).pipe(Effect.mapError(refuse));
    if (turn?.runs === false) {
      yield* operatorClaim(
        input.intentId,
        Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            Effect.gen(function* () {
              const now = yield* store.intent(input.intentId);
              if (now === undefined) return;
              yield* recordTurn(store, now, input.workerIndex, turn);
              yield* finish(store, now, null, intent.chainRun);
            }),
          ),
        ).pipe(Effect.mapError(refuse)),
      );
      return yield* new RunRefused({
        reason: "intent_not_open",
        detail: `intent ${input.intentId} has no worker left to run (${turn.why}); its chain ended with what its workers recorded`,
      });
    }
    // The operator ran the held attempt on a pick of their own (bug-forge B fix 1): the same
    // chain worker resuming it runs on that pick again, not on the worker's pill.
    const pick =
      afterPause && held?.workerIndex === input.workerIndex
        ? held.pick
        : undefined;
    const resumed = yield* operatorClaim(
      input.intentId,
      begin(
        {
          targetId: input.targetId,
          intentId: input.intentId,
          workspace: input.workspace,
          targetFolder: input.targetFolder,
          title: input.title,
          startedAutomatically: input.startedAutomatically,
          ...(pick === undefined
            ? {}
            : {
                ...(pick.instanceId === null
                  ? {}
                  : { instanceId: pick.instanceId }),
                ...(pick.model === null ? {} : { model: pick.model }),
                ...(pick.modelOptions === null
                  ? {}
                  : { modelOptions: pick.modelOptions }),
              }),
        },
        {
          mode: { _tag: "continue", index: input.workerIndex },
          handoff,
          resumedFrom: input.fromAttemptId,
          definitionId: input.definitionId,
          // The pause held this intent's work at this attempt (slice 6d): "Resume after
          // pause", whoever resumes it. A fallback worker that has not run takes nothing up.
          afterPause: afterPause && turn === undefined,
          reopenFrom,
          reopenLineage:
            reopenFrom === undefined
              ? undefined
              : sessionLineage(reopenFrom, attempts),
        },
      ),
    );
    if (turn !== undefined)
      yield* Effect.scoped(
        Effect.flatMap(stores.open(input.targetId), (store) =>
          recordTurn(store, intent, input.workerIndex, turn),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("why a fallback worker ran could not be recorded", {
            intentId: input.intentId,
            cause,
          }),
        ),
      );
    return resumed;
  });

  const steer: RunSupervisor["Service"]["steer"] = Effect.fn(
    "RunSupervisor.steer",
  )(function* (input) {
    const held = supervised.get(input.attemptId);
    if (held === undefined || held.targetId !== input.targetId) {
      return yield* new AttemptSteerRefused({
        reason: "not_running",
        detail: `attempt ${input.attemptId} is not running, so there is nothing to steer; nothing was sent or recorded`,
      });
    }
    if (held.goalId !== input.goalId) {
      return yield* new AttemptSteerRefused({
        reason: "other_goal",
        detail: `attempt ${input.attemptId} works another goal's intent; a round steers only its own goal's workers, and nothing was sent or recorded`,
      });
    }
    return yield* held.lock.withPermit(
      Effect.scoped(
        Effect.gen(function* () {
          if (held.ending) {
            return yield* new AttemptSteerRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} is finishing, so the steer could not reach it; nothing was sent or recorded`,
            });
          }
          // Its worker ended it with end_attempt (bug-forge C3 fix 1, M1).
          if (yield* endRecorded(held)) {
            return yield* new AttemptSteerRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} was ended by its worker with end_attempt, and bit is ending its session; nothing was sent or recorded`,
            });
          }
          const store = yield* stores.open(input.targetId).pipe(
            Effect.mapError(
              (failure) =>
                new AttemptSteerRefused({
                  reason: "not_delivered",
                  detail: `the target's database could not be opened: ${failure.message}`,
                }),
            ),
          );
          const before = yield* store
            .attemptSteerInRound(input.attemptId, input.roundId)
            .pipe(
              Effect.mapError(
                (failure) =>
                  new AttemptSteerRefused({
                    reason: "not_delivered",
                    detail: `the attempt's steers could not be read: ${failure.message}`,
                  }),
              ),
            );
          if (before !== undefined) {
            return yield* new AttemptSteerRefused({
              reason: "already_steered",
              detail: `this round already steered attempt ${input.attemptId} (${new Date(before.deliveredAt).toISOString()}): one steer per attempt per round, and nothing more was sent`,
            });
          }
          // Deliver first. A preemptive steer lands at the worker's next step boundary;
          // a queued one would wait for its whole attempt to end.
          const accepted = yield* Effect.result(
            held.harness.prompt(
              held.harnessSessionId,
              attemptSteerMessage(input.message),
              {
                _tag: "steer",
                urgency: "preemptive",
                messageId: input.messageId,
              },
            ),
          );
          if (accepted._tag === "Failure") {
            yield* Effect.logWarning(
              "a harness would not take a steer into a running attempt",
              { attemptId: input.attemptId, detail: accepted.failure.message },
            );
            return yield* new AttemptSteerRefused({
              reason: "not_delivered",
              detail: `the harness did not take the steer: ${accepted.failure.message}; nothing was recorded`,
            });
          }
          held.steered = true;
          yield* publishSent(
            held,
            "planner",
            senderLine(PLANNER_SENDER, input.message),
            input.messageId,
          );
          // Then record: only a steer the harness took is on the attempt and in the round's
          // stream.
          const recorded = yield* Effect.result(
            store.recordAttemptSteer({
              messageId: input.messageId,
              attemptId: input.attemptId,
              intentId: held.intentId,
              roundId: input.roundId,
              goalId: input.goalId,
              targetId: input.targetId,
              callerScope: input.callerScope,
              operationId: input.operationId,
              message: input.message,
            }),
          );
          if (recorded._tag === "Failure") {
            yield* Effect.logError(
              "a steer reached a worker but could not be recorded",
              {
                attemptId: input.attemptId,
                detail: String(recorded.failure),
                cause: recorded.failure,
              },
            );
          }
          yield* Effect.logInfo("a worker attempt was steered", {
            attemptId: input.attemptId,
            roundId: input.roundId,
            delivered: accepted.success.delivered,
          });
          return {
            attemptId: input.attemptId,
            intentId: held.intentId,
            messageId: input.messageId,
            deliveredAt:
              recorded._tag === "Success" ? recorded.success : Date.now(),
            delivered: accepted.success.delivered,
          } satisfies AttemptSteered;
        }),
      ),
    );
  });

  const goalMessage: RunSupervisor["Service"]["goalMessage"] = Effect.fn(
    "RunSupervisor.goalMessage",
  )(function* (input) {
    const held = supervised.get(input.attemptId);
    if (held === undefined || held.targetId !== input.targetId) {
      return yield* new AttemptSteerRefused({
        reason: "not_running",
        detail: `attempt ${input.attemptId} is not running, so there is nothing to message; nothing was sent or recorded`,
      });
    }
    if (held.goalId !== input.goalId) {
      return yield* new AttemptSteerRefused({
        reason: "other_goal",
        detail: `attempt ${input.attemptId} works another goal's intent; a goal agent messages only its own goal's workers, and nothing was sent or recorded`,
      });
    }
    return yield* held.lock.withPermit(
      Effect.scoped(
        Effect.gen(function* () {
          if (held.ending) {
            return yield* new AttemptSteerRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} is finishing, so the message could not reach it; nothing was sent or recorded`,
            });
          }
          // Its worker ended it with end_attempt (bug-forge C3 fix 1, M1).
          if (yield* endRecorded(held)) {
            return yield* new AttemptSteerRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} was ended by its worker with end_attempt, and bit is ending its session; nothing was sent or recorded`,
            });
          }
          const store = yield* stores.open(input.targetId).pipe(
            Effect.mapError(
              (failure) =>
                new AttemptSteerRefused({
                  reason: "not_delivered",
                  detail: `the target's database could not be opened: ${failure.message}`,
                }),
            ),
          );
          // A retry of a message already delivered answers it again, sends nothing.
          const before = yield* Effect.result(
            store.attemptGoalMessageById(input.messageId),
          );
          if (before._tag === "Success" && before.success !== undefined) {
            return {
              attemptId: input.attemptId,
              intentId: held.intentId,
              messageId: input.messageId,
              deliveredAt: before.success.deliveredAt,
              delivered: false,
            } satisfies AttemptSteered;
          }
          // Deliver first, preemptively: it lands at the worker's next step boundary.
          const accepted = yield* Effect.result(
            held.harness.prompt(
              held.harnessSessionId,
              goalAgentWorkerMessage(input.message, input.actionId !== null),
              {
                _tag: "steer",
                urgency: "preemptive",
                messageId: input.messageId,
              },
            ),
          );
          if (accepted._tag === "Failure") {
            yield* Effect.logWarning(
              "a harness would not take a goal agent's message into a running attempt",
              { attemptId: input.attemptId, detail: accepted.failure.message },
            );
            return yield* new AttemptSteerRefused({
              reason: "not_delivered",
              detail: `the harness did not take the message: ${accepted.failure.message}; nothing was recorded`,
            });
          }
          held.steered = true;
          yield* publishSent(
            held,
            "goal_chat",
            senderLine(GOAL_CHAT_SENDER, input.message),
            input.messageId,
          );
          // Then record: only a message the harness took is on the attempt.
          const recorded = yield* Effect.result(
            store.recordAttemptGoalMessage({
              messageId: input.messageId,
              attemptId: input.attemptId,
              intentId: held.intentId,
              goalId: input.goalId,
              targetId: input.targetId,
              goalSessionId: input.goalSessionId,
              callerScope: input.callerScope,
              operationId: input.operationId,
              message: input.message,
              why: input.why,
              actionId: input.actionId,
            }),
          );
          if (recorded._tag === "Failure") {
            yield* Effect.logError(
              "a goal agent's message reached a worker but could not be recorded",
              {
                attemptId: input.attemptId,
                detail: String(recorded.failure),
                cause: recorded.failure,
              },
            );
          }
          yield* Effect.logInfo("a goal agent messaged a worker attempt", {
            attemptId: input.attemptId,
            goalSessionId: input.goalSessionId,
            critical: input.actionId !== null,
            delivered: accepted.success.delivered,
          });
          return {
            attemptId: input.attemptId,
            intentId: held.intentId,
            messageId: input.messageId,
            deliveredAt:
              recorded._tag === "Success" ? recorded.success : Date.now(),
            delivered: accepted.success.delivered,
          } satisfies AttemptSteered;
        }),
      ),
    );
  });

  /**
   * The start's catch-up (ST3c, ST3b-2 review 1 L1), under the attempt's lock: what reaches
   * its intent now against what its session was sent, told as one notice when they differ.
   * A change committed between the dispatch's read and this one was told to nobody — the
   * attempt was not running yet — so without this it would reach the worker only at its
   * next compaction, while the butler's inbox already lists it as given.
   */
  const catchUpConstraints = (
    held: Supervised,
    sent: AttemptConstraintsInput | undefined,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (sent === undefined) return;
      const now = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(stores.open(held.targetId), (store) =>
            store.constraintsForIntent(held.targetId, held.intentId),
          ),
        ),
      );
      if (now._tag === "Failure") {
        yield* Effect.logWarning(
          "a starting attempt's constraints could not be read again; a change since its dispatch reaches it at its next compaction",
          { attemptId: held.attemptId, cause: String(now.failure) },
        );
        return;
      }
      const lines =
        now.success.revision === sent.revision
          ? []
          : constraintChangeLines(sent.constraints, now.success.given);
      if (lines.length > 0) {
        const messageId = derivedMessageId(
          `${held.attemptId}/constraint`,
          `start:${String(now.success.revision)}`,
        );
        const accepted = yield* Effect.result(
          held.harness.prompt(
            held.harnessSessionId,
            constraintsChangedMessage(lines),
            {
              _tag: "steer",
              urgency: "preemptive",
              messageId,
            },
          ),
        );
        if (accepted._tag === "Failure") {
          yield* Effect.logWarning(
            "a harness would not take a starting attempt's constraint catch-up; its next compaction and the next round's butler cover it",
            { attemptId: held.attemptId, detail: accepted.failure.message },
          );
          return;
        }
        yield* publishSent(
          held,
          "constraints",
          constraintNoticeBubble(lines),
          messageId,
        );
        yield* Effect.logInfo(
          "a starting worker was told the constraint changes since its dispatch",
          {
            attemptId: held.attemptId,
            from: sent.revision,
            to: now.success.revision,
          },
        );
      }
      held.constraintsTold = now.success.revision;
    });

  const tellConstraintChange: RunSupervisor["Service"]["tellConstraintChange"] =
    Effect.fn("RunSupervisor.tellConstraintChange")(
      function* (targetId, change) {
        const one = `- [${change.constraint.id} · ${change.constraint.kind}] ${change.constraint.rule.replace(/\s+/gu, " ").trim()}`;
        const linesFor = {
          applies: [
            "Now applies to you:",
            ...constraintLines([change.constraint]),
          ],
          changed: [
            "Changed, and now reads:",
            ...constraintLines([change.constraint]),
          ],
          lifted: ["No longer applies to you:", one],
        } as const;
        let told = 0;
        for (const notice of change.notices) {
          const held = supervised.get(notice.attemptId);
          if (held === undefined || held.targetId !== targetId) continue;
          // One id per attempt and revision: a change told twice is dropped by the harness.
          const messageId = derivedMessageId(
            `${notice.attemptId}/constraint`,
            `${change.id}:${String(change.revision)}`,
          );
          const taken = yield* held.lock.withPermit(
            Effect.gen(function* () {
              if (held.ending || held.runOver || !held.started) return false;
              // Its start already told it this change, with everything up to its revision.
              if (
                held.constraintsTold !== undefined &&
                change.revision <= held.constraintsTold
              )
                return false;
              if (yield* endRecorded(held)) return false;
              const accepted = yield* Effect.result(
                held.harness.prompt(
                  held.harnessSessionId,
                  constraintsChangedMessage(linesFor[notice.what]),
                  { _tag: "steer", urgency: "preemptive", messageId },
                ),
              );
              if (accepted._tag === "Failure") {
                yield* Effect.logWarning(
                  "a harness would not take a constraint notice into a running attempt; its next compaction and the next round's butler cover it",
                  {
                    attemptId: notice.attemptId,
                    constraintId: change.id,
                    detail: accepted.failure.message,
                  },
                );
                return false;
              }
              // Its own bubble in the worker's live transcript, as a steer's (ST3c, item 14).
              yield* publishSent(
                held,
                "constraints",
                constraintNoticeBubble(linesFor[notice.what]),
                messageId,
              );
              return true;
            }),
          );
          if (taken) {
            told += 1;
            yield* Effect.logInfo("a worker was told of a constraint change", {
              attemptId: notice.attemptId,
              constraintId: change.id,
              what: notice.what,
              revision: change.revision,
            });
          }
        }
        return told;
      },
    );

  /**
   * The start's catch-up for facts (surface tree ST4), as {@link catchUpConstraints}: what
   * reaches its intent now against what its system prompt holds, told as one notice when
   * they differ. A carried-on attempt, whose prompt holds the revision the attempt it
   * carries on was told (F2), learns here what changed since.
   */
  const catchUpFacts = (
    held: Supervised,
    sent: Dispatch["factsSent"],
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (sent === undefined) return;
      const now = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(stores.open(held.targetId), (store) =>
            store.factsForIntent(held.targetId, held.intentId),
          ),
        ),
      );
      if (now._tag === "Failure") {
        yield* Effect.logWarning(
          "a starting attempt's facts could not be read again; a change since its dispatch reaches it at its next compaction",
          { attemptId: held.attemptId, cause: String(now.failure) },
        );
        return;
      }
      const lines =
        now.success.revision === sent.revision
          ? []
          : factChangeLines(sent.facts, now.success.given);
      if (lines.length > 0) {
        const messageId = derivedMessageId(
          `${held.attemptId}/fact`,
          `start:${String(now.success.revision)}`,
        );
        const accepted = yield* Effect.result(
          held.harness.prompt(
            held.harnessSessionId,
            workerFactsChangedMessage(lines),
            { _tag: "steer", urgency: "preemptive", messageId },
          ),
        );
        if (accepted._tag === "Failure") {
          yield* Effect.logWarning(
            "a harness would not take a starting attempt's fact catch-up; its next compaction covers it",
            { attemptId: held.attemptId, detail: accepted.failure.message },
          );
          return;
        }
        yield* publishSent(held, "facts", factNoticeBubble(lines), messageId);
        yield* Effect.logInfo(
          "a starting worker was told the fact changes since its dispatch",
          {
            attemptId: held.attemptId,
            from: sent.revision,
            to: now.success.revision,
          },
        );
      }
      held.factsTold = now.success.revision;
    });

  /** The mark an ended attempt put on a fact, told to the workers it reaches (ST4). */
  const tellContradiction = (
    targetId: string,
    attemptId: string,
  ): Effect.Effect<void> =>
    Effect.scoped(
      Effect.flatMap(stores.open(targetId), (store) =>
        store.contradictionBy(targetId, attemptId),
      ),
    ).pipe(
      Effect.flatMap((change) =>
        change === undefined
          ? Effect.void
          : Effect.asVoid(tellFactChange(targetId, change)),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "a fact a check contradicted could not be told to the workers it reaches; their next compaction covers it",
          { attemptId, cause },
        ),
      ),
    );

  /**
   * A fact added, edited, moved, retired, marked or kept (surface tree ST4): one notice to
   * each running worker it reached or reaches, as {@link tellConstraintChange}.
   */
  const tellFactChange: RunSupervisor["Service"]["tellFactChange"] = Effect.fn(
    "RunSupervisor.tellFactChange",
  )(function* (targetId, change) {
    const one = `- [${change.fact.id}] ${change.fact.body.replace(/\s+/gu, " ").trim()}`;
    const linesFor = {
      applies: ["Now applies to you:", ...factLines([change.fact])],
      changed: ["Changed, and now reads:", ...factLines([change.fact])],
      lifted: ["No longer applies to you:", one],
    } as const;
    let told = 0;
    for (const notice of change.notices) {
      const held = supervised.get(notice.attemptId);
      if (held === undefined || held.targetId !== targetId) continue;
      // One id per attempt and revision: a change told twice is dropped by the harness.
      const messageId = derivedMessageId(
        `${notice.attemptId}/fact`,
        `${change.id}:${String(change.revision)}`,
      );
      const taken = yield* held.lock.withPermit(
        Effect.gen(function* () {
          if (held.ending || held.runOver || !held.started) return false;
          // Its start already told it this change, with everything up to its revision.
          if (held.factsTold !== undefined && change.revision <= held.factsTold)
            return false;
          if (yield* endRecorded(held)) return false;
          const accepted = yield* Effect.result(
            held.harness.prompt(
              held.harnessSessionId,
              workerFactsChangedMessage(linesFor[notice.what]),
              { _tag: "steer", urgency: "preemptive", messageId },
            ),
          );
          if (accepted._tag === "Failure") {
            yield* Effect.logWarning(
              "a harness would not take a fact notice into a running attempt; its next compaction covers it",
              {
                attemptId: notice.attemptId,
                factId: change.id,
                detail: accepted.failure.message,
              },
            );
            return false;
          }
          yield* publishSent(
            held,
            "facts",
            factNoticeBubble(linesFor[notice.what]),
            messageId,
          );
          return true;
        }),
      );
      if (taken) {
        told += 1;
        yield* Effect.logInfo("a worker was told of a fact change", {
          attemptId: notice.attemptId,
          factId: change.id,
          what: notice.what,
          revision: change.revision,
        });
      }
    }
    return told;
  });

  /**
   * What reads otherwise for one running attempt than its task says of a service reached
   * through a host (round contexts4): what was set since that reaches it, and the rules as
   * they are now. Undefined where nothing did, or where what holds came back to the same.
   */
  const permissionsSince = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    held: Supervised,
  ) {
    const sent = held.permissionsSent;
    if (
      sent === undefined ||
      !(yield* store.permissionsReachedSince(
        held.targetId,
        held.attemptId,
        sent.revision,
      ))
    )
      return undefined;
    const since = yield* store.permissionsSetSince(
      held.targetId,
      sent.revision,
    );
    const rules = reachedThroughPart("worker", since.now);
    return rules === sent.rules
      ? undefined
      : {
          rules,
          revision: since.now.revision,
          lines: permissionSetLines({
            target: since.target ? since.now.target : undefined,
            services: since.services,
          }),
        };
  });

  /** Sends one such change into a running attempt, under its lock. False: not taken. */
  const sendPermissions = Effect.fnUntraced(function* (
    held: Supervised,
    change: {
      readonly lines: readonly string[];
      readonly rules: string;
      readonly revision: number;
    },
  ) {
    // One id per attempt and revision: a change told twice is dropped by the harness.
    const messageId = derivedMessageId(
      `${held.attemptId}/permission`,
      String(change.revision),
    );
    const accepted = yield* Effect.result(
      held.harness.prompt(
        held.harnessSessionId,
        workerPermissionsChangedMessage(change.lines, change.rules),
        { _tag: "steer", urgency: "preemptive", messageId },
      ),
    );
    if (accepted._tag === "Failure") {
      yield* Effect.logWarning(
        "a harness would not take what an agent may now do with a reached service; the attempt's next compaction covers it",
        { attemptId: held.attemptId, detail: accepted.failure.message },
      );
      return false;
    }
    held.permissionsTold = change.revision;
    yield* publishSent(
      held,
      "scope",
      permissionNoticeBubble(change.lines),
      messageId,
    );
    yield* Effect.logInfo(
      "a worker was told what it may now do with a reached service",
      { attemptId: held.attemptId, revision: change.revision },
    );
    return true;
  });

  /** The start's catch-up for set options, as {@link catchUpFacts}. */
  const catchUpPermissions = (held: Supervised): Effect.Effect<void> =>
    Effect.scoped(
      Effect.flatMap(stores.open(held.targetId), (store) =>
        permissionsSince(store, held),
      ),
    ).pipe(
      Effect.flatMap((change) =>
        change === undefined
          ? Effect.void
          : Effect.asVoid(sendPermissions(held, change)),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "what a starting attempt may do with reached services could not be read again; a change since its dispatch reaches it at its next compaction",
          { attemptId: held.attemptId, cause },
        ),
      ),
    );

  const tellPermissionChange: RunSupervisor["Service"]["tellPermissionChange"] =
    Effect.fn("RunSupervisor.tellPermissionChange")(
      function* (targetId, change) {
        const told = {
          revision: change.revision,
          rules: reachedThroughPart("worker", change.now),
          lines: permissionSetLines({
            target: change.service === null ? change.now.target : undefined,
            services: change.service === null ? [] : [change.service],
          }),
        };
        let count = 0;
        for (const attemptId of change.attemptIds) {
          const held = supervised.get(attemptId);
          if (held === undefined || held.targetId !== targetId) continue;
          const taken = yield* held.lock.withPermit(
            Effect.gen(function* () {
              if (held.ending || held.runOver || !held.started) return false;
              // Its start, or a later change that got here first, told it this one too.
              if (
                held.permissionsTold !== undefined &&
                change.revision <= held.permissionsTold
              )
                return false;
              if (yield* endRecorded(held)) return false;
              return yield* sendPermissions(held, told);
            }),
          );
          if (taken) count += 1;
        }
        return count;
      },
    );

  /**
   * A message bit put into a running attempt's session, on the live stream (bug-forge C3):
   * the bubble a watched worker transcript draws. Published only, never stored.
   */
  const publishSent = (
    held: Supervised,
    sender:
      "operator" | "goal_chat" | "planner" | "constraints" | "facts" | "scope",
    text: string,
    messageId: string,
  ): Effect.Effect<void> =>
    narrations.publish({
      targetId: held.targetId,
      subject: { _tag: "attempt", attemptId: held.attemptId },
      harnessSessionId: held.harnessSessionId,
      entry: {
        type: "bit",
        sequence: undefined,
        at: Date.now(),
        outcome: undefined,
        detail: { _tag: "sent", sender, text, messageId },
      },
    });

  const operatorMessage: RunSupervisor["Service"]["operatorMessage"] =
    Effect.fn("RunSupervisor.operatorMessage")(function* (input) {
      const held = supervised.get(input.attemptId);
      if (held === undefined || held.targetId !== input.targetId) {
        return yield* new AttemptMessageRefused({
          reason: "not_running",
          detail: `attempt ${input.attemptId} is not running in this server, so there is no worker to message; nothing was sent`,
        });
      }
      return yield* held.lock.withPermit(
        Effect.gen(function* () {
          if (held.windingDown !== undefined || held.forceStopping) {
            return yield* new AttemptMessageRefused({
              reason: "winding_down",
              detail: `attempt ${input.attemptId} is winding down because its goal was ${held.windingDown?.why ?? "paused"}; it takes no more messages, and nothing was sent`,
            });
          }
          if (
            held.ending ||
            !held.started ||
            held.stopRequested ||
            held.plannerStopping
          ) {
            return yield* new AttemptMessageRefused({
              reason: "finishing",
              detail: `attempt ${input.attemptId} is ${held.started ? "ending" : "still starting"}, so the message could not reach its worker; nothing was sent`,
            });
          }
          // Its worker ended it with end_attempt (bug-forge C3 fix 1, M1): it has ended.
          if (yield* endRecorded(held)) {
            return yield* new AttemptMessageRefused({
              reason: "finishing",
              detail: `this attempt has ended: its worker ended attempt ${input.attemptId} with end_attempt, and bit is ending its session; nothing was sent`,
            });
          }
          // One id per message, even two in one millisecond (fix 2, found by L1's test): a
          // harness takes a message id once, so a shared one would drop the second.
          operatorSends += 1;
          const messageId = derivedMessageId(
            `${input.attemptId}/operator`,
            `${String(Date.now())}/${String(operatorSends)}`,
          );
          // Preemptive, as the goal agent's and the planner's are: on top of the current step.
          const accepted = yield* Effect.result(
            held.harness.prompt(
              held.harnessSessionId,
              operatorWorkerMessage(input.message),
              { _tag: "steer", urgency: "preemptive", messageId },
            ),
          );
          if (accepted._tag === "Failure") {
            // The harness's sentence only: never the operator's words.
            yield* Effect.logWarning(
              "a harness would not take the operator's message into a running attempt",
              { attemptId: input.attemptId, detail: accepted.failure.message },
            );
            return yield* new AttemptMessageRefused({
              reason: "not_delivered",
              detail: `the harness did not take the message: ${accepted.failure.message}; nothing was sent`,
            });
          }
          held.steered = true;
          const sentAt = Date.now();
          // Held until the transcript has it (fix 2, L1): a reload before then still shows it.
          const holding = untaken.get(input.attemptId) ?? {
            targetId: held.targetId,
            messages: new Map(),
          };
          holding.messages.set(messageId, {
            messageId,
            text: input.message,
            acceptedAt: sentAt,
            takenAt: undefined,
          });
          untaken.set(input.attemptId, holding);
          yield* publishSent(held, "operator", input.message, messageId);
          yield* Effect.logInfo("the operator messaged a worker attempt", {
            attemptId: input.attemptId,
            delivered: accepted.success.delivered,
          });
          return { sentAt, delivered: accepted.success.delivered };
        }),
      );
    });

  const untakenMessages: RunSupervisor["Service"]["untakenMessages"] = (
    input,
  ) =>
    Effect.sync(() => {
      // Its own record of the target, not the running entry's: the hold outlives nothing
      // but itself, and only the run's end empties it.
      const holding = untaken.get(input.attemptId);
      if (holding === undefined || holding.targetId !== input.targetId)
        return [];
      // One the harness took a while ago leaves on its own timer (`noteTaken`, C4 N2).
      const shown: UntakenOperatorMessage[] = [];
      for (const [id, message] of holding.messages) {
        if (input.written.has(id)) {
          holding.messages.delete(id);
          continue;
        }
        shown.push({
          messageId: message.messageId,
          text: message.text,
          acceptedAt: message.acceptedAt,
        });
      }
      if (holding.messages.size === 0) untaken.delete(input.attemptId);
      return shown.sort((left, right) => left.acceptedAt - right.acceptedAt);
    });

  const afterTriage: RunSupervisor["Service"]["afterTriage"] = (place) =>
    chainLock(place.intentId)
      .withPermit(
        Effect.gen(function* () {
          const reclaimed = yield* Effect.scoped(
            Effect.flatMap(stores.open(place.targetId), (store) =>
              Effect.gen(function* () {
                const given = yield* store.reclaimTriageHeld(
                  place.intentId,
                  LEAVE_KINDS,
                );
                if (given !== undefined) return given;
                // Its worker is parked on a report bit gave up checking (round yolo1): no
                // verdict will wake it, so its chain goes on from here.
                const intent = yield* store.intent(place.intentId);
                if (intent?.claimedByAttemptId == null) return undefined;
                const parked = yield* store.loadAttempt(
                  intent.claimedByAttemptId,
                  place.targetId,
                );
                return parked !== undefined &&
                  isParkedNow(parked, intent) &&
                  (yield* store.reportHoldingIntent(place.intentId)) ===
                    undefined
                  ? { attemptId: parked.id, targetId: place.targetId }
                  : undefined;
              }),
            ),
          );
          if (reclaimed === undefined) return;
          yield* Effect.logInfo(
            "an intent held open by triage is driven on: nothing of it is unchecked any more",
            { intentId: place.intentId, attemptId: reclaimed.attemptId },
          );
          yield* chainStep(place.targetId, place.intentId, {
            workspace: place.workspace,
            title: place.title,
            targetFolder: place.targetFolder,
          });
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError(
            "an intent held open by triage could not be driven on; the next settlement or start tries again",
            { targetId: place.targetId, intentId: place.intentId, cause },
          ),
        ),
      );

  /** The sentence last recorded for an intent's waiting wake: recorded again only if it changed. */
  const wakeWaits = new Map<string, string>();

  const wake: RunSupervisor["Service"]["wake"] = (place) =>
    chainLock(place.intentId)
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const read = yield* Effect.scoped(
            Effect.flatMap(stores.open(place.targetId), (store) =>
              Effect.gen(function* () {
                const intent = yield* store.intent(place.intentId);
                if (
                  intent === undefined ||
                  intent.status !== "claimed" ||
                  intent.claimedByAttemptId === null
                )
                  return undefined;
                const parked = yield* store.loadAttempt(
                  intent.claimedByAttemptId,
                  place.targetId,
                );
                if (parked === undefined || !isParkedNow(parked, intent))
                  return undefined;
                const owed = yield* store.owedWakesOfIntent(place.intentId);
                if (owed.length === 0) return undefined;
                return {
                  intent,
                  parked,
                  owed,
                  attempts: yield* store.attemptsForIntent(place.intentId),
                  handoff: yield* handoffFrom(store, intent, parked),
                };
              }),
            ),
          );
          if (read === undefined) return "not_due" as const;
          /*
           * A paused goal starts nothing, and the wake waits for it to run again. Not
           * checked here (F6c remove-next item 6, Follow-ups L): the goal loop gives a paused
           * goal no places, and the hand-over claim — the first thing `begin` does — refuses
           * it as `goal_not_active` ("… is paused"), which waits below and records nothing.
           */
          const { parked, owed } = read;
          const said: { noReopen?: string } = {};
          const started = yield* Effect.result(
            begin(
              {
                targetId: place.targetId,
                intentId: place.intentId,
                workspace: place.workspace,
                title: place.title,
                targetFolder: place.targetFolder,
                startedAutomatically: true,
              },
              {
                mode: {
                  _tag: "handover",
                  from: parked.id,
                  index: parked.chain_index ?? 0,
                },
                // What a fresh worker is handed when the session will not reopen: the
                // parked attempt was never asked for a summary — it was waiting.
                handoff: {
                  ...read.handoff,
                  summaryMissing:
                    read.handoff.summary === undefined
                      ? "its worker was parked while its report was checked, so none was asked: read the attempt and its report"
                      : read.handoff.summaryMissing,
                },
                resumedFrom: parked.id,
                handBackTo: parked.id,
                reopenFrom: parked,
                reopenLineage: sessionLineage(parked, read.attempts),
                wake: {
                  // An acceptance leaves a fresh worker nothing to do.
                  reopenOnly: owed.some((each) => each.verdict === "accepted"),
                  said,
                },
              },
            ),
          );
          if (started._tag === "Success") {
            const reopened =
              started.success.harnessSessionId === parked.harness_session_id;
            yield* Effect.logInfo(
              reopened
                ? "a parked worker was woken with its verdict, in its own session"
                : "a parked worker's session could not be reopened; a fresh worker was told its verdict",
              {
                intentId: place.intentId,
                parkedAttemptId: parked.id,
                attemptId: started.success.attemptId,
                reports: owed.map((each) => each.reportId),
              },
            );
            wakeWaits.delete(place.intentId);
            return "woken" as const;
          }
          const refusal = started.failure;
          // Not the worker's, and it may pass: the target is full, the goal stopped
          // running, the harness or the store did not answer. The claim went back to the
          // parked attempt, and the goal loop tries again on its own timer.
          if (
            said.noReopen === undefined &&
            !isWorkersOwnFailure(refusal) &&
            !wakeCannotHeal(refusal)
          ) {
            yield* Effect.logInfo(
              "a parked worker could not be woken now; it stays parked",
              {
                intentId: place.intentId,
                parkedAttemptId: parked.id,
                reason: refusal.reason,
                detail: refusal.detail,
              },
            );
            if (refusal.reason === "target_at_capacity")
              return "no_place" as const;
            /*
             * Why it waits goes into the intent's history (F6c fix 1, L2), once while the
             * sentence stays the same: the page says the actual reason, not "a place".
             * Not for a goal that stopped running meanwhile — the page says that from the
             * goal — and a record that fails changes nothing: the wake is retried anyway.
             */
            if (
              refusal.reason !== "goal_not_active" &&
              wakeWaits.get(place.intentId) !== refusal.detail
            ) {
              wakeWaits.set(place.intentId, refusal.detail);
              yield* Effect.scoped(
                Effect.flatMap(stores.open(place.targetId), (store) =>
                  store.recordChainEvent({
                    intentId: place.intentId,
                    kind: WAKE_WAITING_KIND,
                    payload: {
                      attemptId: parked.id,
                      reason: refusal.reason,
                      detail: refusal.detail,
                      reports: owed.map((each) => each.reportId),
                    },
                  }),
                ),
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "why a parked worker's wake waits could not be recorded",
                    { intentId: place.intentId, cause },
                  ),
                ),
              );
            }
            return "waiting" as const;
          }
          // Neither its session nor a fresh worker could start — or what stands in the way
          // does not pass by itself (F6c fix 1, L2): the chain lets the claim go —
          // completed on an accepted report, or open for the operator.
          wakeWaits.delete(place.intentId);
          yield* chainStep(
            place.targetId,
            place.intentId,
            {
              workspace: place.workspace,
              title: place.title,
              targetFolder: place.targetFolder,
            },
            () => false,
            said.noReopen ?? refusal.detail,
          );
          return "released" as const;
        }),
      )
      .pipe(
        Effect.map((ran) => (Option.isSome(ran) ? ran.value : "waiting")),
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logError(
              "a parked worker's wake failed; it stays parked and the next check tries again",
              { targetId: place.targetId, intentId: place.intentId, cause },
            ),
            "waiting" as const,
          ),
        ),
      );

  const stopParked: RunSupervisor["Service"]["stopParked"] = (input) =>
    Effect.gen(function* () {
      const row = yield* Effect.scoped(
        Effect.flatMap(stores.open(input.targetId), (store) =>
          Effect.gen(function* () {
            const attempt = yield* store.loadAttempt(
              input.attemptId,
              input.targetId,
            );
            if (attempt === undefined) return undefined;
            const intent = yield* store.intent(attempt.intent_id);
            return intent !== undefined && isParkedNow(attempt, intent)
              ? attempt
              : undefined;
          }),
        ),
      );
      if (row === undefined) return undefined;
      const trimmed = input.reason?.trim() ?? "";
      // Under the chain's lock, waited for: a wake that is starting takes the claim first,
      // and this stop then finds the attempt no longer parked — Stop the woken worker.
      return yield* chainLock(row.intent_id).withPermit(
        Effect.gen(function* () {
          const stopped = yield* Effect.scoped(
            Effect.flatMap(stores.open(input.targetId), (store) =>
              Effect.gen(function* () {
                const done = yield* store.recordParkedStop(
                  input.attemptId,
                  trimmed === "" ? null : trimmed,
                );
                return done ? yield* store.intent(row.intent_id) : undefined;
              }),
            ),
          );
          if (stopped === undefined) return undefined;
          yield* Effect.logInfo(
            "the operator stopped a parked worker; its chain releases the claim",
            { intentId: row.intent_id, attemptId: input.attemptId },
          );
          yield* chainStep(input.targetId, row.intent_id, {
            workspace: input.workspace,
            title: input.title,
            targetFolder: input.targetFolder,
          });
          // Its place was none, but work may start now: the intent is open again.
          yield* announce(signals, {
            _tag: "runEnded",
            targetId: input.targetId,
            goalId: stopped.goalId,
            intentId: row.intent_id,
          });
          return {
            attemptId: input.attemptId,
            targetId: input.targetId,
            harnessSessionId: row.harness_session_id ?? "",
            status: row.status as AttemptTerminalStatus,
            credentialsRevoked: 0,
            stoppedAt: Date.now(),
          } satisfies RunStopped;
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logError("a parked worker's stop failed", {
            targetId: input.targetId,
            attemptId: input.attemptId,
            cause,
          }),
          undefined,
        ),
      ),
    );

  /** Whether an intent's goal names a fallback worker. One that cannot be read says no. */
  const namesFallback = (targetId: string, intentId: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* stores.open(targetId);
        const intent = yield* store.intent(intentId);
        return (
          intent !== undefined &&
          (yield* store.goalSettings(intent.goalId)).settings.fallbackWorker !==
            null
        );
      }),
    ).pipe(Effect.orElseSucceed(() => false));

  const resumeChains: RunSupervisor["Service"]["resumeChains"] = Effect.fn(
    "RunSupervisor.resumeChains",
  )(function* (targets) {
    let driven = 0;
    for (const place of targets) {
      const targetId = place.targetId;
      const waiting = yield* Effect.scoped(
        Effect.flatMap(stores.open(targetId), (store) => store.chainsWaiting()),
      ).pipe(Effect.orElseSucceed(() => []));
      for (const entry of waiting) {
        const step = chainLock(entry.intent_id).withPermit(
          chainStep(targetId, entry.intent_id, place).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                "a worker chain could not be driven on at startup",
                {
                  targetId,
                  intentId: entry.intent_id,
                  cause,
                },
              ),
            ),
          ),
        );
        // A step that may ask the worker evaluator takes minutes: the start does not wait.
        if (yield* namesFallback(targetId, entry.intent_id))
          yield* Effect.forkIn(step, serviceScope);
        else yield* step;
        driven += 1;
      }
    }
    return driven;
  });

  const stop: RunSupervisor["Service"]["stop"] = Effect.fn(
    "RunSupervisor.stop",
  )(function* (attemptId, reason) {
    const fiber = yield* FiberMap.get(fibers, attemptId);
    const alone = Option.isNone(fiber) ? readAlone.get(attemptId) : undefined;
    if (alone !== undefined) {
      // Its run is over; what is stopped is the reading of it, and the chain pauses.
      alone.stopped = true;
      return {
        attemptId,
        targetId: alone.attempt.target_id,
        harnessSessionId: alone.attempt.harness_session_id ?? "",
        status: alone.attempt.status as AttemptTerminalStatus,
        credentialsRevoked: 0,
        stoppedAt: Date.now(),
      } satisfies RunStopped;
    }
    if (Option.isNone(fiber)) {
      return yield* new RunRefused({
        reason: "unknown_attempt",
        detail: `nothing is running under ${attemptId} in this process. If its row still says 'running' it was left by a process that is gone, and the startup sweep is what settles it.`,
      });
    }
    const held = supervised.get(attemptId);
    const trimmed = reason?.trim() ?? "";
    // Its run is being read for a refusal (round workerfb1): that is cut short, and its chain
    // step pauses the chain.
    const reading = held?.beingRead === true;
    // Still starting (5a review 4, L1): the reason goes with the stop to the start's cleanup,
    // which records it — there is no supervised entry to record it on yet.
    // Also while its opening prompt is being taken (held, not yet answered): a start the
    // operator stopped there pauses its intent too (goal port D1, live), or Plan automatically
    // would start it again at once. Only a start's cleanup reads this.
    if (startingRuns.has(attemptId))
      startStops.set(attemptId, {
        by: "operator",
        reason: trimmed === "" ? null : trimmed,
      });
    // Until its half-made session is ended it keeps its place, as a stopped start (L2).
    if (held === undefined && startingRuns.has(attemptId))
      releasingStarts.add(attemptId);
    /*
     * Its worker already ended it with end_attempt (bug-forge C3 fix 1, M1): the verdict
     * stands, so the Stop is not recorded as the operator's and does not pause the chain — it
     * only ends the session now rather than after the grace (the run's finalizer interrupts
     * it, and the settlement reads the end). A run already in its chain step is left to it.
     */
    const endedByWorker = held !== undefined && (yield* endRecorded(held));
    // After its turn, the attempt is taking its handoff summary (fix 1, H1): the stop ends
    // that, records the summary missing and pauses the chain.
    if (held !== undefined && held.ending && !endedByWorker && !reading)
      held.handoffStopped = true;
    if (held !== undefined && (!endedByWorker || reading))
      held.stopRequested = true;
    // The operator's stop is recorded before the interrupt, so the settlement and the chain
    // after it read it as "Stopped by you": the chain does not advance.
    if (held !== undefined && !held.ending && !endedByWorker) {
      yield* Effect.scoped(
        Effect.flatMap(stores.open(held.targetId), (store) =>
          store.recordAttemptStop(attemptId, trimmed === "" ? null : trimmed),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "an operator's stop could not be recorded on its attempt; it is stopped anyway",
            { attemptId, cause },
          ),
        ),
      );
    }
    // Still starting, not yet supervised (fix 3, F1): the interrupt stops the start, whose
    // cleanup settles the row before the fiber ends. The Stop is answered once the row is
    // settled, the credential revoked and the claim given back (5a review 4, L3); ending
    // the session goes on in the run's own fiber — or, if the start got past its cleanup,
    // once the fiber is done, as before.
    const starting = startingRuns.get(attemptId);
    if (held === undefined && starting !== undefined) {
      const answered = Deferred.makeUnsafe<void>();
      stopAnswers.set(attemptId, answered);
      yield* Effect.forkDetach(Fiber.interrupt(fiber.value));
      yield* Effect.raceFirst(
        Deferred.await(answered),
        Effect.asVoid(Fiber.await(fiber.value)),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            stopAnswers.delete(attemptId);
          }),
        ),
      );
    } else if (reading || (endedByWorker && held?.ending === true)) {
      yield* Fiber.await(fiber.value);
    } else {
      yield* Fiber.interrupt(fiber.value);
    }
    const targetId = held?.targetId ?? starting?.targetId ?? "";
    // The row says what the stop came to; the memory of settlements is the fallback.
    const row =
      targetId === ""
        ? undefined
        : yield* Effect.scoped(
            Effect.flatMap(stores.open(targetId), (store) =>
              store.loadAttempt(attemptId, targetId),
            ),
          ).pipe(Effect.orElseSucceed(() => undefined));
    const settled = settlements.get(attemptId);
    const status: AttemptTerminalStatus | undefined =
      row !== undefined && row.status !== "running"
        ? (row.status as AttemptTerminalStatus)
        : settled?.status;
    return {
      attemptId,
      targetId,
      harnessSessionId: held?.harnessSessionId ?? row?.harness_session_id ?? "",
      status: status ?? "interrupted",
      credentialsRevoked: settled?.grants ?? 0,
      stoppedAt: Date.now(),
    } satisfies RunStopped;
  });

  const plannerStop: RunSupervisor["Service"]["plannerStop"] = (input) =>
    detached(stopForPlanner(input));
  const stopForPlanner = Effect.fn("RunSupervisor.plannerStop")(function* (
    input: AttemptStopInput,
  ) {
    const held = supervised.get(input.attemptId);
    if (held === undefined || held.targetId !== input.targetId) {
      return yield* new AttemptStopRefused({
        reason: "not_running",
        detail: `attempt ${input.attemptId} is not running, so there is nothing to stop; nothing was sent or recorded`,
      });
    }
    if (held.goalId !== input.goalId) {
      return yield* new AttemptStopRefused({
        reason: "other_goal",
        detail: `attempt ${input.attemptId} works another goal's intent; a round stops only its own goal's workers, and nothing was sent or recorded`,
      });
    }
    const fiber = yield* FiberMap.get(fibers, input.attemptId);
    if (Option.isNone(fiber)) {
      return yield* new AttemptStopRefused({
        reason: "not_running",
        detail: `attempt ${input.attemptId} is not running in this process; nothing was sent or recorded`,
      });
    }
    // Under the attempt's lock, like a steer: the stop reaches a run still waiting on its
    // session, or finds it finishing and is refused.
    const recorded = yield* held.lock.withPermit(
      Effect.scoped(
        Effect.gen(function* () {
          if (
            held.ending ||
            held.stopRequested ||
            held.plannerStopping ||
            // Its worker ended it with end_attempt (bug-forge C3 fix 1, M1).
            (yield* endRecorded(held))
          ) {
            return yield* new AttemptStopRefused({
              reason: held.plannerStopping ? "already_stopped" : "not_running",
              detail: held.plannerStopping
                ? `attempt ${input.attemptId} is already being stopped by the planner; nothing more was sent`
                : `attempt ${input.attemptId} is finishing or already being stopped, so the planner's stop could not reach it; nothing was sent or recorded`,
            });
          }
          const store = yield* stores.open(input.targetId).pipe(
            Effect.mapError(
              (failure) =>
                new AttemptStopRefused({
                  reason: "not_recorded",
                  detail: `the target's database could not be opened: ${failure.message}; nothing was stopped`,
                }),
            ),
          );
          const row = yield* store
            .loadAttempt(input.attemptId, input.targetId)
            .pipe(
              Effect.mapError(
                (failure) =>
                  new AttemptStopRefused({
                    reason: "not_recorded",
                    detail: `the attempt could not be read: ${failure.message}; nothing was stopped`,
                  }),
              ),
            );
          if (row !== undefined && row.stopped_at !== null) {
            return yield* new AttemptStopRefused({
              reason: "already_stopped",
              detail: `attempt ${input.attemptId} was already stopped${row.stopped_by === "planner" ? " by the planner" : " by the operator"}; nothing more was sent`,
            });
          }
          // Taken: a second stop is refused from here, and a failed record gives it back.
          held.plannerStopping = true;
          // 1. The message first, if the harness still takes it: preemptive, as a steer is
          //    sent (Pi: `steer`; Claude Code: "Send now"), so it lands at the worker's next
          //    step boundary, right before the stop ends its session.
          const delivered = yield* Effect.result(
            held.harness
              .prompt(
                held.harnessSessionId,
                attemptStopMessage(input.reason, input.message),
                {
                  _tag: "steer",
                  urgency: "preemptive",
                  messageId: input.messageId,
                },
              )
              .pipe(Effect.timeout(askTimeout)),
          );
          if (delivered._tag === "Success")
            yield* publishSent(
              held,
              "planner",
              senderLine(PLANNER_SENDER, input.message),
              input.messageId,
            );
          if (delivered._tag === "Failure") {
            yield* Effect.logWarning(
              "a harness would not take a planner's stop message; the attempt is stopped anyway",
              {
                attemptId: input.attemptId,
                detail: String(delivered.failure),
              },
            );
          }
          // 2. Recorded before the interrupt, so the settlement and the chain after it read
          //    "Stopped by planner" and move on rather than pause.
          const at = yield* store
            .recordPlannerStop({
              attemptId: input.attemptId,
              intentId: held.intentId,
              goalId: input.goalId,
              targetId: input.targetId,
              roundId: input.roundId,
              callerScope: input.callerScope,
              operationId: input.operationId,
              messageId: input.messageId,
              reason: input.reason,
              message: input.message,
              messageDelivered: delivered._tag === "Success",
            })
            .pipe(
              Effect.mapError((failure) =>
                failure._tag === "PlannerStopRefused"
                  ? new AttemptStopRefused({
                      reason:
                        failure.reason === "already_stopped"
                          ? "already_stopped"
                          : "not_running",
                      detail: `${failure.detail}; nothing was stopped`,
                    })
                  : new AttemptStopRefused({
                      reason: "not_recorded",
                      detail: `the stop could not be recorded: ${failure.message}; nothing was stopped`,
                    }),
              ),
              Effect.tapError(() =>
                Effect.sync(() => {
                  held.plannerStopping = false;
                }),
              ),
            );
          return { at, delivered: delivered._tag === "Success" };
        }),
      ),
    );
    // 3. The stop itself, on the operator's path: the run's fiber is interrupted, its
    //    session asked to stop, the row settled, the grants revoked — and its chain moves
    //    on in that fiber. Answered once the row is settled, not once the next worker
    //    started.
    const settledAnswer = Deferred.makeUnsafe<string>();
    settledAnswers.set(input.attemptId, settledAnswer);
    yield* Effect.forkDetach(Fiber.interrupt(fiber.value));
    const status = yield* Deferred.await(settledAnswer).pipe(
      Effect.timeout(askTimeout),
      Effect.map((settled): string | null => settled),
      Effect.orElseSucceed(() => null),
      Effect.ensuring(
        Effect.sync(() => {
          settledAnswers.delete(input.attemptId);
        }),
      ),
    );
    yield* Effect.logInfo("a planner round stopped a worker attempt", {
      attemptId: input.attemptId,
      roundId: input.roundId,
      reason: input.reason,
      messageDelivered: recorded.delivered,
      status,
    });
    return {
      attemptId: input.attemptId,
      intentId: held.intentId,
      messageId: input.messageId,
      stoppedAt: recorded.at,
      messageDelivered: recorded.delivered,
      status,
    } satisfies AttemptStopped;
  });

  /* ── The wind-down (slice 6d) ──────────────────────────────────────────── */

  /**
   * Stops a start that has not been answered yet, for its goal's wind-down: its cleanup
   * gives the claim back, as a chain's own stop of a start does — not as an operator's, so
   * the intent stays the loop's to start again once the goal runs.
   */
  const stopStartForWindDown = (
    attemptId: string,
    why: AttemptWindDownWhy,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const fiber = yield* FiberMap.get(fibers, attemptId);
      if (Option.isNone(fiber)) return false;
      if (!startStops.has(attemptId))
        startStops.set(attemptId, {
          by: "chain",
          why:
            why === "compactions"
              ? "stopped while it started, because its session had compacted past its goal's number"
              : `stopped while it started, because the goal was ${why === "paused" ? "paused" : why === "ended" ? "ended" : "completed"}`,
        });
      const held = supervised.get(attemptId);
      if (held === undefined) releasingStarts.add(attemptId);
      else {
        // Its opening prompt may be accepted before the interrupt lands: then it is a run
        // that started, and it settles as one its wind-down stopped (1b in the chain step),
        // never as one the server stopped.
        held.windingDown = { why, at: Date.now() };
        yield* Effect.scoped(
          Effect.flatMap(stores.open(held.targetId), (store) =>
            store.recordAttemptWindDown({ attemptId, why, message: "" }),
          ),
        ).pipe(Effect.ignore);
      }
      // Answered once its start's cleanup has run, as a Stop on a start is (5a review 4, L3).
      const answered = Deferred.makeUnsafe<void>();
      stopAnswers.set(attemptId, answered);
      yield* Effect.forkDetach(Fiber.interrupt(fiber.value));
      yield* Effect.raceFirst(
        Deferred.await(answered),
        Effect.asVoid(Fiber.await(fiber.value)),
      ).pipe(
        Effect.timeout(askTimeout),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            stopAnswers.delete(attemptId);
          }),
        ),
      );
      return true;
    });

  const windDown: RunSupervisor["Service"]["windDown"] = (input) =>
    detached(
      Effect.gen(function* () {
        const held = supervised.get(input.attemptId);
        const starting = startingRuns.get(input.attemptId);
        if (
          held === undefined ||
          held.targetId !== input.targetId ||
          held.goalId !== input.goalId
        ) {
          if (
            held === undefined &&
            starting !== undefined &&
            starting.goalId === input.goalId
          )
            return (yield* stopStartForWindDown(input.attemptId, input.why))
              ? ({ _tag: "stopping" } as const)
              : ({ _tag: "not_running" } as const);
          return { _tag: "not_running" } as const;
        }
        // Its opening prompt is not in yet: nothing has run to wind down, so it is stopped.
        if (!held.started)
          return (yield* stopStartForWindDown(input.attemptId, input.why))
            ? ({ _tag: "stopping" } as const)
            : ({ _tag: "not_running" } as const);
        const template = yield* Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            briefText(store, input.targetId, "pause-wind-down-request"),
          ),
        ).pipe(Effect.orDie);
        const message = windDownRequestMessage(template, {
          why: input.why,
          minutes: input.minutes,
          role: "worker",
        });
        return yield* held.lock.withPermit(
          Effect.gen(function* () {
            // Its turn already ended: its chain step runs, and its result counts as usual.
            if (held.ending) return { _tag: "finishing" } as const;
            // Its worker ended it with end_attempt (bug-forge C3 fix 1, M1): nothing is asked,
            // and it settles with its own verdict as bit ends its turn.
            if (yield* endRecorded(held)) return { _tag: "finishing" } as const;
            if (held.windingDown !== undefined)
              return { _tag: "delivered", at: held.windingDown.at } as const;
            // A triager checking a positive of its is cut short (findings loop F4): the
            // worker waits in that call, and would take this request only once it returns.
            // The positive is recorded as awaiting a check, and the call answers.
            if (Option.isSome(triageCuts))
              yield* PubSub.publish(triageCuts.value.published, {
                targetId: input.targetId,
                attemptId: input.attemptId,
                why:
                  input.why === "paused"
                    ? "its goal was paused while the triager ran"
                    : input.why === "compactions"
                      ? "its attempt was wound down after its compactions while the triager ran"
                      : "its goal was ended while the triager ran",
              });
            // Delivered as a steer, preemptively: at the worker's next step boundary, after
            // the tool call it is in returns (Pi), or by ending the turn it is in (Claude
            // Code's Send now, which keeps the last tool result).
            const delivered = yield* Effect.result(
              held.harness
                .prompt(held.harnessSessionId, message, {
                  _tag: "steer",
                  urgency: "preemptive",
                  messageId: derivedMessageId(
                    `${input.attemptId}/wind-down`,
                    "request",
                  ),
                })
                .pipe(Effect.timeout(askTimeout)),
            );
            // Recorded either way (review 1, L1): an attempt the harness would not take the
            // request into is still one its goal's wind-down asked, so its chain step holds
            // its intent in place for Resume — the refusal said beside the message.
            const refused =
              delivered._tag === "Failure"
                ? delivered.failure.message
                : undefined;
            if (delivered._tag === "Success") held.steered = true;
            const at = yield* Effect.scoped(
              Effect.flatMap(stores.open(input.targetId), (store) =>
                store.recordAttemptWindDown({
                  attemptId: input.attemptId,
                  why: input.why,
                  message,
                  refused,
                  openCalls: callLines([...held.openCalls.values()]),
                }),
              ),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.as(
                  Effect.logError(
                    "a wind-down request reached a worker but could not be recorded",
                    { attemptId: input.attemptId, cause },
                  ),
                  Date.now(),
                ),
              ),
            );
            held.windingDown = { why: input.why, at };
            if (delivered._tag === "Failure") {
              yield* Effect.logWarning(
                "a harness would not take a wind-down request; the attempt is force-stopped when its window runs out",
                { attemptId: input.attemptId, detail: refused },
              );
              return { _tag: "undelivered", at } as const;
            }
            yield* Effect.logInfo("a worker attempt was asked to wind down", {
              attemptId: input.attemptId,
              goalId: input.goalId,
              why: input.why,
              delivered: delivered.success.delivered,
            });
            return { _tag: "delivered", at } as const;
          }),
        );
      }),
    );

  const forceStop: RunSupervisor["Service"]["forceStop"] = (
    attemptId,
    why = "paused",
  ) =>
    detached(
      Effect.gen(function* () {
        const fiber = yield* FiberMap.get(fibers, attemptId);
        if (Option.isNone(fiber)) return;
        const held = supervised.get(attemptId);
        if (held === undefined || !held.started) {
          // Said with the wind-down's own reason (review 1, N3): an End or a completion is
          // not a pause.
          yield* stopStartForWindDown(attemptId, why);
          return;
        }
        if (held.forceStopping) return;
        held.forceStopping = true;
        // Every call in flight — Claude Code runs parallel tool calls (review 1, L2): whether
        // any of them took effect is not known, and each is said so.
        const uncertainCall = callLines([...held.openCalls.values()]);
        yield* Effect.scoped(
          Effect.flatMap(stores.open(held.targetId), (store) =>
            store.recordAttemptForceStop({ attemptId, uncertainCall }),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "a force-stop could not be recorded on its attempt; it is stopped anyway",
              { attemptId, cause },
            ),
          ),
        );
        // In its chain step (a handoff summary): the step pauses as on a stop.
        const reading = held.beingRead;
        if (held.ending && !reading) held.handoffStopped = true;
        held.stopRequested = true;
        yield* Effect.logInfo(
          "a worker attempt's wind-down ran out; it is stopped by force",
          { attemptId, uncertainCall },
        );
        if (reading) yield* Fiber.await(fiber.value);
        else yield* Fiber.interrupt(fiber.value);
      }),
    ).pipe(Effect.catchCause(() => Effect.void));

  const endGoalSessions: RunSupervisor["Service"]["endGoalSessions"] = (
    input,
  ) =>
    detached(
      Effect.gen(function* () {
        let ended = 0;
        for (const [attemptId, held] of [...sessionRefs]) {
          if (held.goalId !== input.goalId || held.targetId !== input.targetId)
            continue;
          // A run still going, or in its chain step, ends its own session.
          if (supervised.has(attemptId) || startingRuns.has(attemptId))
            continue;
          yield* endAttemptSession({
            id: attemptId,
            harness_session_id: held.ref.id,
            harness_instance_id: null,
          });
          yield* credentials.revokeAttempt(attemptId);
          ended += 1;
        }
        /*
         * A goal that **ended** wakes nobody again (findings loop F6c): its parked attempts
         * end with it. Each one's chain step runs once more and — finding its goal ended —
         * does not park it: a report still in review holds the intent open as it would
         * for a worker that is gone, so its verdict is still recorded and an acceptance
         * still completes the intent. A paused goal keeps them parked: the wake waits.
         * (The step starts nothing under an ended goal, so it is given no placement.)
         */
        const parked = yield* Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            Effect.gen(function* () {
              const goal = yield* store.loadGoal(input.goalId);
              return goal === undefined ||
                goal.status === "running" ||
                goal.status === "paused"
                ? []
                : yield* store.parkedOfGoal(input.goalId);
            }),
          ),
        ).pipe(Effect.orElseSucceed(() => []));
        for (const each of parked)
          yield* chainLock(each.intent_id)
            .withPermit(
              chainStep(input.targetId, each.intent_id, {
                workspace: "",
                title: "",
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logError(
                  "a parked attempt could not be released at its goal's end",
                  {
                    intentId: each.intent_id,
                    attemptId: each.attempt_id,
                    cause,
                  },
                ),
              ),
            );
        // Every settled attempt's credential, whoever holds its session: idempotent.
        const attempts = yield* Effect.scoped(
          Effect.flatMap(stores.open(input.targetId), (store) =>
            store.attemptsForGoal(input.goalId),
          ),
        ).pipe(Effect.orElseSucceed(() => [] as readonly AttemptRow[]));
        for (const attempt of attempts)
          if (
            attempt.status !== "running" &&
            !supervised.has(attempt.id) &&
            !startingRuns.has(attempt.id)
          )
            yield* credentials.revokeAttempt(attempt.id);
        return ended;
      }),
    ).pipe(Effect.orElseSucceed(() => 0));

  return RunSupervisor.of({
    start,
    continueAttempt,
    stop,
    windDown,
    forceStop,
    endGoalSessions,
    resume,
    steer,
    tellConstraintChange,
    tellFactChange,
    tellPermissionChange,
    goalMessage,
    operatorMessage,
    untakenMessages,
    resumeChains,
    afterTriage,
    wake,
    stopParked,
    plannerStop,
    active: Effect.sync(() => {
      const runs = new Map<string, ActiveRun>();
      for (const held of supervised.values())
        runs.set(held.attemptId, {
          targetId: held.targetId,
          goalId: held.goalId,
          intentId: held.intentId,
          attemptId: held.attemptId,
        });
      for (const [attemptId, starting] of startingRuns)
        if (!runs.has(attemptId))
          runs.set(attemptId, {
            targetId: starting.targetId,
            goalId: starting.goalId,
            intentId: starting.intentId,
            attemptId,
          });
      return [...runs.values()];
    }),
    running: Effect.sync(() =>
      [...supervised.values()].map((held): RunningAttempt => ({
        attemptId: held.attemptId,
        targetId: held.targetId,
        intentId: held.intentId,
        harnessSessionId: held.harnessSessionId,
        startedAt: held.startedAt,
      })),
    ),
  });
});

/**
 * The handoff note a planner's stop leaves the next worker (slice 6c): the stop's reason and
 * the message the main agent wrote, in bit's words round them.
 */
export const plannerStopNote = (
  reason: string | null,
  message: string,
): string =>
  `The planner stopped this attempt${reason === null || reason.trim() === "" ? "" : ` ${inBrackets(reason)}`} and left you this note:\n\n${message}`;

/** Why Run or Resume is refused while an intent's chain moves to its next worker. */
const handoverDetail = (intentId: string): string =>
  `intent ${intentId}'s worker chain is moving from one worker to the next right now; it is claimed, and nothing was changed`;

/** How long a finishing worker gets to write its handoff summary. */
export const HANDOFF_SUMMARY_TIMEOUT: Duration.Input = "5 minutes";

/** How often the worker evaluator is asked before a run is left unchecked: as the planner's. */
const WORKER_CHECK_TRIES = 2;

/** What the next worker is told about the attempt before it. */
interface HandoffSource {
  readonly attemptId: string;
  readonly attemptNumber: number;
  /** The folder it worked in (goal port W1); null before W1 or without a target folder. */
  readonly folder: string | null;
  /** The finishing attempt's chain worker, from 1; `null` outside a chain. */
  readonly worker: number | null;
  readonly outcome: HandoffAttemptOutcome;
  readonly summary: string | undefined;
  readonly summaryMissing: string | undefined;
  /** Its positives dismissed after they were recorded (findings loop F4), one line each. */
  readonly dismissed: string | undefined;
  /**
   * The observations of its session that the session's own result check contests (F5
   * review 1, L8), one bullet each. Its own field (F5 review 2, L4): never in the summary.
   */
  readonly contested: string | undefined;
  readonly lastRequests: string;
  /** It was asked to wind down by its goal's pause (slice 6d). */
  readonly woundDown: boolean;
  /** Its wind-down was cut off by the server's stop or a lost session (bug-forge B fix 1). */
  readonly cutOff: boolean;
}

/**
 * The worker's answer to the summary request: the assistant's words after the last
 * `handoff-summary-request` message, so an earlier turn's last words are never taken for it.
 */
export const summaryAfterRequest = (
  entries: readonly MessageEntry[],
): string => {
  let from = -1;
  entries.forEach((entry, index) => {
    if (
      entry.type === "user" &&
      entry.text.includes('kind="handoff-summary-request"')
    )
      from = index;
  });
  return lastAssistantText(from < 0 ? [] : entries.slice(from + 1)).trim();
};

/**
 * Why a wound-down attempt has no handoff summary (bug-forge B fix 1, M1): said from how its
 * run ended. A run the server's stop cut off answered nothing, and the next worker is told to
 * read it rather than that it said nothing.
 */
export const missingWindDownAnswer = (
  end: WindDownEnd,
  unreadable: boolean,
  attempt: { readonly wind_down_refused: string | null },
): string => {
  switch (end) {
    case "server_stopped":
      return "the server stopped while it wound down, before it answered the wind-down request; whether its last tool calls took effect is unknown";
    case "lost":
      return "its session ended while it wound down, before it answered the wind-down request; whether its last tool calls took effect is unknown";
    case "force_stopped":
      return attempt.wind_down_refused !== null
        ? "its harness would not take the wind-down request, and it was force-stopped when the window ran out"
        : "it was force-stopped before it answered the wind-down request";
    case "stopped":
      return "it was stopped before it answered the wind-down request";
    case "answered":
      return unreadable
        ? "its transcript could not be read after the wind-down"
        : "it answered the wind-down request with nothing";
  }
};

/**
 * A wound-down worker's answer (slice 6d): the assistant's words after the last
 * `wind-down-request` message — its handoff summary for the attempt that resumes the intent.
 */
export const summaryAfterWindDown = (
  entries: readonly MessageEntry[],
): string => {
  let from = -1;
  entries.forEach((entry, index) => {
    if (
      entry.type === "user" &&
      entry.text.includes('kind="wind-down-request"')
    )
      from = index;
  });
  return lastAssistantText(from < 0 ? [] : entries.slice(from + 1)).trim();
};

/** Why a failed attempt failed, from its transcript: the last error the harness recorded. */
const failureOf = (
  entries: readonly MessageEntry[] | undefined,
): string | undefined => {
  if (entries === undefined) return undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const error = entries[index]?.error;
    if (error !== undefined && error.trim() !== "") return oneLine(error, 400);
  }
  return undefined;
};

/**
 * Whether a refused start is the worker's own failure, which skips it (fix 1, H2; fix 2,
 * M-1): its harness instance is not configured here or did not come up. Everything else
 * pauses the chain — the goal, the server, and a harness that did not answer
 * (`harness_unreachable`), which is an outage every worker on that instance would hit, not
 * this worker's result.
 */
export const isWorkersOwnFailure = (refusal: RunRefused): boolean =>
  refusal.reason === "harness_not_ready";

/**
 * Whether what refused a parked worker's wake cannot pass by itself (F6c fix 1, L2): the
 * worker's agent is no longer in the target's set. Trying again would refuse the same way
 * for good, so the wake does not wait: the claim is let go as when neither the session
 * nor a fresh worker could start (F6c §6) — the intent completes on an accepted report,
 * or goes back to open for the operator, whose next worker is told the verdict. A harness
 * that did not answer, a store that could not be read, a full target and a paused goal
 * all pass, and wait.
 */
export const wakeCannotHeal = (refusal: RunRefused): boolean =>
  refusal.reason === "definition_unavailable";

/**
 * An attempt's own folder inside its target's (goal port W1): `<workspace>/attempts/<id>`.
 * One place builds it, so the brief, the row and the session's cwd cannot disagree.
 */
export const attemptFolderOf = (workspace: string, attemptId: string): string =>
  join(workspace, "attempts", attemptId);

/**
 * Whether two directories are the same one (bug-forge C4): the path a harness reports for a
 * session against the folder bit made for the attempt. Resolved, then — when both exist — by
 * their real paths, since a harness may report a symlink's target.
 */
const sameDirectory = (reported: string, own: string): boolean => {
  if (resolve(reported) === resolve(own)) return true;
  try {
    return realpathSync(reported) === realpathSync(own);
  } catch {
    return false;
  }
};

/**
 * Whether Resume may reopen this settled attempt's harness session (bug-forge C4): it ended
 * **without a verdict because of an interruption** — wound down by a Pause (Paused), or cut off
 * by a server stop or crash — so its worker's work is unfinished. A verdict, a stop by the
 * operator or the planner, a failure, a start that never ran, or a finished turn (`succeeded`)
 * starts fresh. The caller also checks that no later attempt holds the session now.
 */
export const sessionResumable = (attempt: AttemptRow): boolean =>
  (attempt.status === "interrupted" || attempt.status === "uncertain") &&
  attempt.end_verdict === null &&
  attempt.stopped_at === null &&
  attempt.start_refusal === null &&
  attempt.harness_session_id !== null;

/**
 * A reopened attempt's `continues_attempt_id` lineage, newest first and itself included, each
 * with its number among the intent's attempts (bug-forge C4 fix 1, L2). Stops at the attempt
 * that opened the session, or at a link the intent's attempts do not hold.
 */
export const sessionLineage = (
  from: AttemptRow,
  attempts: readonly AttemptRow[],
): readonly { readonly row: AttemptRow; readonly number: number }[] => {
  const lineage: { readonly row: AttemptRow; readonly number: number }[] = [];
  let row: AttemptRow | undefined = from;
  while (
    row !== undefined &&
    !lineage.some((seen) => seen.row.id === row?.id)
  ) {
    const index = attempts.findIndex((each) => each.id === row?.id);
    lineage.push({
      row,
      number: index < 0 ? attempts.length + 1 : index + 1,
    });
    const previous: string | null = row.continues_attempt_id;
    row =
      previous === null
        ? undefined
        : attempts.find((each) => each.id === previous);
  }
  return lineage;
};

/**
 * Whether another attempt than `attemptId` holds harness session `sessionId` in this process
 * (bug-forge C4): a session ref it was handed, or a run it supervises. Resume reopens a paused
 * attempt's session under the same id, so ending "the session with this id" for the paused
 * attempt would reach the reopened one's turn.
 */
export const sessionHeldByAnother = (
  attemptId: string,
  sessionId: string,
  refs: readonly { readonly attemptId: string; readonly sessionId: string }[],
  runs: readonly { readonly attemptId: string; readonly sessionId: string }[],
): boolean =>
  [...refs, ...runs].some(
    (held) => held.attemptId !== attemptId && held.sessionId === sessionId,
  );

/**
 * How the attempt a reopened session continues was cut off, for its resume message.
 *
 * An `uncertain` attempt is one nobody learned the end of, and who settled it says why
 * (F6c fix 1, n1): the startup sweep found it after **bit's server** had died under it;
 * the supervisor that watched it saw only **its own session** go — the worker's CLI died,
 * or its harness stopped answering — while bit's server ran on. A worker parked that way
 * is told so, and that the verdict is in.
 */
export const resumedStoryOf = (
  from: AttemptRow,
  settledBy?: "supervisor" | "recovery",
): ResumedSessionStory =>
  from.wind_down_at !== null
    ? windDownCutOff(windDownEndOfRow(from)) || from.force_stopped_at !== null
      ? "paused_cut_off"
      : "paused"
    : from.status === "uncertain"
      ? settledBy === "supervisor"
        ? from.parked_at !== null
          ? "parked_session_lost"
          : "session_lost"
        : "outcome_unknown"
      : // Its turn ended to wait for a verdict, and bit parked it (findings loop F6c).
        from.parked_at !== null && from.status !== "interrupted"
        ? "parked"
        : "server_stopped";
