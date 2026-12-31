/**
 * A planner round outlives the request that opens it, and runs as a **chain** (goal-loop
 * slice 4a): each challenger in order, then the main agent, each in a fresh session.
 *
 * This is `run/supervisor.ts`'s shape applied to the second kind of supervised work, and
 * it is deliberately a sibling rather than a variation: the round row is the durable
 * record, the fiber is the ephemeral one, the claim is taken synchronously before the fork,
 * narration is subscribed before each prompt, a stage's credential lives exactly as long as
 * its stage, and the settlement table is the shared one in `run/settlement.ts`.
 *
 * ## The chain
 *
 * A round snapshots the goal's settings when it opens (`planner_rounds.chain`) and writes
 * one `round_stages` row per chain row, all `waiting` — so a settings change applies from
 * the next round, and the Planner tab can draw every stage from rows. Then, stage by stage:
 *
 * 1. Its opening text (the definition's, as last saved — a custom challenger's own) and its
 *    brief: the **planner round brief** for the first stage, the **challenger stage brief**
 *    for every later one, which carries every earlier stage's drafts and suggestions. The
 *    chain is cumulative, and the main agent, last, reads all of it.
 * 2. Its harness, model and **thinking level** from its row's pill (the level goes to the
 *    harness as the model's first option descriptor).
 * 3. The exact message is stored on the stage row **before** the session exists, with the
 *    session id the harness was told to use — a process that dies in between leaves a row
 *    pointing at a session the sweep can ask about, never a session no row names.
 * 4. A fresh session in `planning/<roundId>-s<n>/`, a credential for **this stage only** —
 *    `round` for the main agent on `planner/mcp`, `challenger` for a challenger on
 *    `challenger/mcp` — and the registration that carries it.
 * 5. The prompt, then `waitForIdle`. The stage's verdict comes from `roundSettlementFor`
 *    over its session, as a round's did: `settled` is `done`, anything else is `skipped`.
 * 6. Its scope closes: the registration is withdrawn, the credential revoked and the
 *    session **ended** (`endSession`), whatever the stage came to.
 *
 * **A stage that fails is skipped and the chain carries on**: an opening that cannot be
 * read, a harness that cannot be resolved, a session that will not open, a prompt that is
 * refused, a model that errors. Its row says why. Quota fallback is slice 7's; an
 * out-of-quota stage is a plain failure here.
 *
 * **One exception, checked before anything is claimed:** the main agent's harness must
 * resolve. A round whose main agent cannot run would conclude nothing, so it is refused
 * `harness_not_ready` naming the instance, exactly as a single-stage round was.
 *
 * ## The butler, before the chain
 *
 * Stage **0** of every round is its **butler** (surface tree ST3b-1): the housekeeping the
 * main agent used to do while planning. It is handed an **inbox** in place of the briefing —
 * the goal's workers running now, with their control detail, and the operator's notes not
 * yet resolved — and its tools are the ones that act on those: `steer_attempt`,
 * `stop_attempt`, `resolve_planner_note` and the reads. It has its own
 * endpoint (`butler/mcp`) and its own credential (`butler`), minted for its stage and revoked
 * when its stage ends, like every stage's.
 *
 * - **It runs only when its inbox has something.** A round with no worker running and no
 *   note waiting finishes the butler's row `skipped` with {@link STAGE_NOT_NEEDED} as it
 *   opens: no session, no directory, no credential.
 * - **It fails safe.** It is a stage like the others, so a butler that fails, or whose
 *   session dies, is `skipped` with why and the chain carries on; what it did not finish is
 *   in the next round's inbox, because the inbox is read from the record each round. For a
 *   **note** that takes one more rule (fix round 1): the main agent, which has no steer and
 *   no stop, is told in one line that the butler did not finish and to leave the notes it
 *   cannot carry out, and `record_round_disposition` goes through with the round's notes
 *   unresolved — `@bit/contracts`' `butlerDidNotFinish`, read from the butler's row by both.
 * - **The creative stages are briefed after it.** Their briefing is built again once the
 *   butler's stage has ended — a worker it stopped is no longer "Running now", a note it
 *   resolved is no longer listed — restricted to the round's own notes. If that read fails,
 *   they get the briefing built before the butler ran, which is the same record a moment
 *   older. The opening is rendered again with it, so the running count it names is the one
 *   "Running now" lists after a stop. Either way their "Running now" is one line an intent: the control detail is the
 *   butler's alone.
 *
 * ## The evaluator and the fallback main agent, after the chain
 *
 * A goal may name a second main agent on a model of another family (round fallback1). A
 * model may refuse part of its work, and its provider's filter may stop it; the round it
 * then leaves looks like any other. So where one is set, up to three stages follow the main
 * agent's, whose session is over and whose credential is revoked by then:
 *
 * - **Was it refused?** bit saw it stopped by a filter, failed, not ready, out of quota or
 *   without a recorded end: yes, and no model is asked. Otherwise the **evaluator** reads the
 *   whole transcript of its run and says ({@link looked}). It is given nothing else, has one
 *   write, and gets two tries; after that what was recorded stands, marked "not checked".
 * - **Refused:** the **fallback** runs, on the main agent's definition with an opening of its
 *   own ahead (`@bit/prompts`' `fallback.ts`), at its own endpoint (`fallback/mcp`), briefed
 *   from the record as it stands now.
 * - **Its run is looked at the same way**, by a second evaluator stage. Refused too: the
 *   round is stopped. There is no third agent.
 *
 * Whether the fallback can stand in is decided as the round opens ({@link fallbackState}):
 * one whose harness is not ready, or whose model is of the main agent's family, does not run,
 * and its row says why once it is needed. And a main agent whose own harness is not ready no
 * longer refuses the round when the fallback is ready: its stage is skipped and the fallback
 * plans.
 *
 * **Ends are held.** What either agent records with `record_round_disposition` waits on its
 * own stage row and takes effect with the check that lets it stand, in one transaction. A
 * close ends no goal before that. A round that is stopped, wound down or cut by the server
 * before the check never applies one, and the next round plans again.
 *
 * ## How the round settles
 *
 * - The chain ran to its end: `settled` when the main agent's stage is `done` — or, where a
 *   fallback is set, when one of the two was found not refused or could not be checked — else
 *   `uncertain`: a round whose main agent was skipped concluded nothing.
 * - **A refusal ended it**: a filter, or the model itself, and nobody took over. The store
 *   settles it `settled` with `stopped`, which neither counts nor resets the streak.
 * - **Stop round** interrupts the fiber: the current stage is interrupted (its session is
 *   asked to stop and then ended), drafts so far are kept, nothing more is promoted, and the
 *   round settles `interrupted`. Stages that never ran are `not_run`.
 * - A shutdown does the same for every round in flight, bounded by
 *   {@link SETTLEMENT_ASK_TIMEOUT}. A process that dies leaves the row `running` for the
 *   startup sweep, which reconciles it through the session the row names — the stage that
 *   was live — and closes its open stages.
 *
 * Settlement also records whether the whole chain found **nothing new** and the streak of
 * such rounds (the store's `settleRound`), and finishes the goal **Completed · Not met** when
 * the streak reaches the round's "End as not met after". A goal the planner finished — Met
 * by the main agent's disposition, or Not met here — has its goal-agent sessions closed the
 * way the operator's end closes them.
 *
 * **No prompt is ever resubmitted**, on any path: a re-prompted stage would mint fresh
 * operation ids and write a second set of drafts or intents no receipt could recognise.
 *
 * ## Steering
 *
 * A steer from the goal agent reaches **the stage running now**, under the same one-permit
 * lock as before: each stage publishes its entry when its prompt is accepted and withdraws
 * it, under the lock, before its scope closes. Between stages there is nothing to steer, and
 * the answer is `noLiveRound`.
 */
import {
  BUTLER_DEFINITION_ID,
  CHALLENGER_DEFINITION_ID,
  INTENT_KIND_LABELS,
  IntentStatus,
  MAIN_AGENT_DEFINITION_ID,
  PlanRefused,
  STAGE_BUTLER_STOPPED,
  STOPPED_BY_SAFETY_FILTER,
  stageRole,
  STAGE_FORCE_STOPPED,
  STAGE_BUTLER_PAUSED_GOAL,
  STAGE_FALLBACK_NOT_NEEDED,
  STAGE_NOTHING_TO_EVALUATE,
  STAGE_NOT_NEEDED,
  STAGE_STOPPED_BY_OPERATOR,
  STAGE_STOPPED_BY_SERVER,
  plannerStageServerName,
  builtInGoalSettings,
  butlerDidNotFinish,
  type ChainAgent,
  type StageCheck,
  type StageKind,
  type PromptTemplate,
  type PlanRoundStarted,
  type RoundTrigger,
  type RunningRound,
  defaultPillInstance,
  intentResultPhrase,
} from "@bit/contracts";
import { WORKER_REFUSED_MARK, withInconclusiveReason } from "@bit/contracts";
import { literalDefault } from "@bit/env";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Redacted,
  Schema,
  Semaphore,
  Stream,
  type Duration,
} from "effect";

import { logRefusedOpen } from "../harness/harnessFailure";
import {
  AgentHarness,
  type SteerUrgency,
  type TerminalOutcome,
} from "../harness/agentHarness";
import { readScopeBlock } from "../briefing/scopeBlock";
import {
  DEFAULT_GOAL_BRIEFING_MAX_CHARS,
  briefedContexts,
  buildGoalBriefing,
  TASK_BRIEFING_MAX_CHARS,
  butlerHasWork,
  renderButlerInbox,
  type GoalBriefingTooLarge,
  type PreparedGoalBriefing,
} from "../briefing/goalBriefing";
import {
  STAGE_MESSAGE_KIND,
  evaluationMessage,
  permissionsOn,
  sessionPermissions,
  stageMessageWithDrafts,
  roundOpeningSection,
  steerMessage,
  roleSystemPrompt,
  taskReadyMessage,
  windDownRequestMessage,
  type BriefedStage,
  type RoundOpeningKind,
  type StageDrafts,
  type WhatChanged,
  type WorkerSkillLine,
  waitingItemsSection,
} from "@bit/prompts";
import { agentNamed, briefText, definitionText } from "../agent/promptTexts";
import { intentResultOf } from "../briefing/intentResult";
import type { WindDownWhy } from "../persistence/windDownStore";
import { SessionTasks } from "../agent/sessionTasks";
import { butlerTask, plannerTask } from "../agent/taskContent";
import { WorkerActivity } from "../run/workerActivity";
import { askModels, thinkingOptions } from "../harness/modelOptions";
import { HarnessResolver, type ResolvedHarness } from "../harness/resolver";
import { FleetStore } from "../persistence/fleet";
import * as identifier from "../persistence/identifier";
import {
  ObservationStore,
  callerScopeOf,
  operatorScope,
  type RoundTerminalStatus,
} from "../persistence/store";
import {
  BUTLER_STAGE,
  fallbackStages,
  roundChainOf,
  type RoundChain,
} from "../persistence/chainStore";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { roleDirectory, type RoleDirectory } from "../harness/roleDirectory";
import {
  SETTLEMENT_ASK_TIMEOUT,
  renderEnd,
  settlementFor,
  type SupervisionEnd,
} from "../run/settlement";
import { narratesOnSharedBus, RunNarrations } from "../run/narration";
import { WorkerEndpoints } from "../run/supervisor";
import { LoopSignals, announce } from "../run/steering";
import { whyNoVerdict } from "../run/proxyLookup";
import {
  isInFlight,
  type GoalWorkInFlight,
  type StoredWhatChanged,
} from "../persistence/goalLoopStore";
import {
  evaluatorPill,
  fallbackState,
  mainAgentRun,
  plansTheRound,
  seenRefusal,
  type PlanningStageEnd,
} from "./fallbackAgent";
import {
  givenOf,
  mainAgentReplies,
  readMainTranscript,
  transcriptRoom,
} from "./mainTranscript";
import { sessionSkills } from "../skills/sessionSkills";
import { optionalBitSkills } from "../skills/skillStore";
import { BIT_WORKER_SKILLS } from "../skills/catalogue";
import { GoalCriticalActions } from "./criticalActions";

/**
 * The server's ceiling on intents per round. A goal round's limit is its settings'
 * "Intents per round" (goal-loop slice 4a); this only caps it. The figure is the default of
 * `@bit/env`'s `PLANNER_ROUND_BUDGET` entry, which `main.ts` reads over it.
 */
export const DEFAULT_ROUND_BUDGET: number =
  literalDefault("plannerRoundBudget");

/**
 * How many settled rounds are kept for a stop response to report.
 *
 * `run/supervisor.ts`'s `SETTLEMENT_MEMORY`, for its reason: a courtesy for a response
 * body and not a record. The record is the round row and its `plan.round.settled` event.
 */
const SETTLEMENT_MEMORY = 64;

/** What opening one planner round needs. */
export interface PlanInput {
  /** Whose graph this round plans over, and whose database it writes to. */
  readonly targetId: string;
  /**
   * The goal to plan. It is **claimed**, not created: the round is refused unless the goal
   * exists in this target and is `active`, and unless no other round is working it. The
   * objective is the goal's own and is not a field here, for the reason `RunInput` has no
   * `question`: a second source for it would be two answers to "what is this about".
   */
  readonly goalId: string;
  /**
   * The engagement's own folder, where *workers* run, or `undefined` for a target that
   * has none.
   *
   * **Not where this session runs.** A round runs in `targets/<id>/planning/<roundId>/`,
   * which this supervisor obtains through `roleDirectory` and which the caller cannot
   * name. This field is here only so the containment check can refuse a planning directory
   * that lies *inside* the workspace, and it is required — explicitly `undefined` when
   * there is none — because an optional field is a check that silently does not run for
   * the caller who forgets it (`harness/roleDirectory.ts`'s `RoleDirectoryInput.workspace`).
   */
  readonly workspace: string | undefined;
  /** Shown as the session's title in the harness's own UI. */
  readonly title: string;
  /**
   * Which configured harness to run the round on: the operator's explicit pick, else the
   * server's default.
   *
   * **No suggestion tier, unlike a run.** An intent may suggest an instance for the worker
   * that answers it (the spec's decision 13); nothing suggests one for a planner, because
   * nothing but the operator has an opinion about where planning happens. So the two-tier
   * order here is the whole order, and an explicit pick that cannot be had is refused
   * `harness_not_ready` rather than falling back — for `chooseHarness`'s reason: the round
   * row records what actually ran.
   */
  readonly instanceId?: string | undefined;
  /** Which model, inside that instance. Absent means the instance's own default. */
  readonly model?: string | undefined;
  /**
   * The ceiling on the rendered goal briefing, in characters. Defaults to
   * `DEFAULT_GOAL_BRIEFING_MAX_CHARS`.
   *
   * Configuration the caller holds — `main.ts` reads `GOAL_BRIEFING_MAX_CHARS` and the
   * browser API passes the same figure to the briefing panel — rather than something this
   * supervisor decides, so the number an operator watched on that panel is the number a
   * round is refused against.
   *
   * **It bounds the briefing, not the prompt.** See `plan/roundPrompt.ts`: the round's
   * framing wraps the briefing, so what the model receives is larger, and both lengths are
   * reported on the started round rather than left to be inferred.
   */
  readonly briefingMaxChars?: number | undefined;
  /**
   * An instruction from the goal agent this round is being opened to carry out.
   *
   * Decision 12's second clause, and the fallback {@link PlanSupervisor.steer} takes when
   * no round is live: the directive goes into the round's *opening prompt* rather than
   * being stored anywhere, because there is nowhere to store it — the goal agent's own
   * session is the memory (decision 12) and this build keeps no directive table.
   *
   * Absent for an operator's "Plan next", which carries no instruction at all.
   */
  readonly directive?: string | undefined;
  /**
   * What started this round (goal-loop slice 6c), recorded on its row and shown on the
   * round list, and the intents whose outcome did. It chooses the main agent's opening: a
   * heartbeat opens on supervision or on the stall, an intent's outcome on what changed.
   * Absent is `plan_next`.
   */
  readonly trigger?:
    | {
        readonly startedBy: RoundTrigger;
        readonly intentIds?: readonly string[] | undefined;
      }
    | undefined;
}

/**
 * What a started round answers with, and what one this process is driving looks like.
 *
 * **Both now live in `@bit/contracts`, and so does {@link PlanRefused}.** They were
 * declared here while nothing a browser could reach used them, with this file saying the
 * decision had an expiry attached to the arrival of `POST /goals/:goalId/plan`. That route
 * is this slice's, so the three moved; `contracts/plan.ts` carries the prose for every
 * field and every refusal reason. Re-exported from here so the supervisor's own call sites
 * and tests do not have to know which side of the boundary each shape sits on.
 *
 * `PlanRoundStopped` stayed behind, deliberately: nothing answers with it. Stopping a round
 * is the planner view's control and arrives with it, and publishing a shape no route
 * returns is the mistake the move corrects.
 */
export { PlanRefused } from "@bit/contracts";
export type { PlanRoundStarted, RunningRound } from "@bit/contracts";

/** What a stopped round answers with. Server-side; see above. */
export interface PlanRoundStopped {
  readonly roundId: string;
  readonly targetId: string;
  readonly harnessSessionId: string;
  readonly status: RoundTerminalStatus;
  readonly credentialsRevoked: number;
  /**
   * Authenticated MCP requests this round's credential made, from
   * {@link McpCallCounter.countFor}, or `null` when this process has no settlement for the
   * round and therefore does not know.
   *
   * **Zero means the round never reached its own tool surface**, which is a different fact
   * from a round that had its tools and chose to say nothing — see {@link settle}, where
   * the figure is read and where the distinction is made for every settlement path rather
   * than only for a stop.
   *
   * **`null` is the whole reason this is nullable, and it was reported as `0`.** That
   * single figure is the entire mitigation for DECISIONS.md §24.2 caveat 1 — the measured
   * case where a registration is connected and not yet callable — so it exists
   * only to separate "this round never had its tools" from "it had them and said nothing".
   * A stop whose settlement was not recorded knows neither, and answering `0` there made
   * "we do not know" indistinguishable from "it never called", which is a false negative on
   * the one diagnostic that condition has. The companion fields take the same care in their
   * own way: `status` answers `uncertain` rather than claiming one.
   */
  readonly toolCallsSeen: number | null;
  readonly stoppedAt: number;
}

/**
 * What this process recorded about one round's settlement, or nothing.
 *
 * Nothing is reachable in one window: the stretch between a round's row being committed
 * and its first finalizer being registered. An interruption delivered in there settles
 * nothing and remembers nothing — the startup sweep is what reconciles that row — so a
 * `stop` that lands on it has a fiber to interrupt and no settlement to report.
 */
export interface RememberedSettlement {
  readonly status: RoundTerminalStatus;
  readonly grants: number;
  readonly toolCallsSeen: number;
}

/**
 * What a stop answers, from the round's entry and the settlement this process recorded.
 *
 * A pure function, exported for the reason `run/settlement.ts`'s table is: the interesting
 * part is what it says when a source is **absent**, and that is three decisions rather than
 * three defaults. `status` claims `uncertain` rather than a status it did not observe,
 * `toolCallsSeen` claims nothing at all, and `targetId` / `harnessSessionId` fall back to
 * empty strings because a stop with no entry is answering about a round it never held.
 */
export const roundStopReport = (input: {
  readonly roundId: string;
  readonly held:
    Pick<RunningRound, "targetId" | "harnessSessionId"> | undefined;
  readonly settled: RememberedSettlement | undefined;
  readonly stoppedAt: number;
}): PlanRoundStopped => ({
  roundId: input.roundId,
  targetId: input.held?.targetId ?? "",
  harnessSessionId: input.held?.harnessSessionId ?? "",
  // Absent only if the finalizer could not settle, which it reports in the log. The
  // response says `uncertain` there rather than claiming a status, which is the same answer
  // the row would carry.
  status: input.settled?.status ?? "uncertain",
  credentialsRevoked: input.settled?.grants ?? 0,
  // From the same `settle` call that wrote the log line, so a stop reports the figure the
  // log carries rather than re-reading a counter that has moved on — and `null` where there
  // is no such call, because the alternative is reporting a zero nobody measured.
  toolCallsSeen: input.settled?.toolCallsSeen ?? null,
  stoppedAt: input.stoppedAt,
});

/**
 * What steering a goal's live round came to.
 *
 * **A tagged result rather than a refusal, because "no round is live" is not an error —
 * it is the other branch of decision 12.** The goal agent steers a live round *or* opens
 * one whose prompt already carries the directive, and the caller has to be able to take
 * the second branch without reading a reason string. Everything that genuinely went wrong
 * — the harness, the store — is still a {@link PlanRefused} in the error channel.
 *
 * `noLiveRound` covers three states that are one state to a caller: this goal has never
 * had a round, its last round settled, or **a round was live and settled while the steer
 * was being decided**. That last one is DECISIONS.md §24.1's consequence 5, and it is the
 * reason this answer exists at all: on a harness that never refuses a prompt, a late
 * steer does not fail, it silently starts a new unsupervised execution, so the supervisor has to refuse to deliver rather
 * than let the harness decide.
 */
export type SteerAttempt =
  | {
      readonly _tag: "steered";
      readonly roundId: string;
      readonly targetId: string;
      readonly goalId: string;
      readonly harnessSessionId: string;
      readonly urgency: SteerUrgency;
      /**
       * False when the harness had already accepted this message id: nothing was sent
       * again. A retried steer, in other words, and the round is not steered twice.
       */
      readonly delivered: boolean;
    }
  | {
      /**
       * A round is live but its main agent has not been prompted yet (goal-loop slice 4a,
       * fix 1): the steer is held for this round's main agent and appears in its opening.
       * It never reaches a challenger.
       *
       * **Held durably** (fix 2): a `round_steers` row, its receipt and
       * `plan.round.steer.queued` are written before this answers. `plan.round.steered`
       * follows only when the main agent takes it; if the round ends first it is marked
       * not delivered, with the reason, and never moves to a later round.
       */
      readonly _tag: "queued";
      readonly roundId: string;
      readonly targetId: string;
      readonly goalId: string;
      /** False when this operation was already queued: nothing was queued again. */
      readonly delivered: boolean;
    }
  | { readonly _tag: "noLiveRound" };

/**
 * Collapses everything the start half can fail with into one typed refusal.
 *
 * `run/supervisor.ts`'s `refuse`, with the round's own reason table. The distinctions kept
 * are the ones an operator acts on — is this the goal, the harness, the directory or the
 * database — and the ones that only matter to us go to the log with their structure
 * intact.
 */
const refuse = (error: {
  readonly _tag: string;
  readonly message?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly targetId?: string;
}): PlanRefused => {
  switch (error._tag) {
    // One reason each, taken from the one the store gave. `openRound`'s own refusals are
    // `MutationError`s and are never mapped by their sentence.
    case "MutationError": {
      const detail =
        error.detail ?? error.message ?? "no planner round could be opened";
      switch (error.reason) {
        case "unauthorized":
          return new PlanRefused({ reason: "goal_not_found", detail });
        case "invalid":
          return new PlanRefused({ reason: "goal_not_active", detail });
        case "conflict":
          return new PlanRefused({ reason: "round_conflict", detail });
        default:
          return new PlanRefused({ reason: "store_unavailable", detail });
      }
    }
    case "FleetError":
      return new PlanRefused({
        reason:
          error.reason === "invalid_role_id"
            ? "planning_directory_unusable"
            : "target_unavailable",
        detail: error.message ?? "that target could not be opened",
      });
    case "RoleDirectoryRefused":
      return new PlanRefused({
        reason: "planning_directory_unusable",
        detail: error.message ?? "this round's directory cannot be used",
      });
    case "HarnessTransportError":
    case "HarnessDecodeError":
      return new PlanRefused({
        reason: "harness_unreachable",
        detail: error.message ?? "the agent harness did not answer",
      });
    case "HarnessNotReady":
      return new PlanRefused({
        reason: "harness_not_ready",
        detail:
          error.message ?? "that harness instance is not usable on this server",
      });
    default:
      return new PlanRefused({
        reason: "store_unavailable",
        detail:
          error.message ?? "this target's database could not be written to",
      });
  }
};

export class PlanSupervisor extends Context.Service<
  PlanSupervisor,
  {
    /**
     * Opens a planner round and returns as soon as the prompt is accepted.
     *
     * Does **not** wait for the round. By the time this returns the `planner_rounds` row
     * exists, the goal claim is held, the planning directory is made, the harness session
     * exists under the goal's lineage, a round-scoped credential is minted and registered,
     * and the prompt has been accepted. Everything after that is the fiber's.
     */
    readonly start: (
      input: PlanInput,
    ) => Effect.Effect<PlanRoundStarted, PlanRefused | GoalBriefingTooLarge>;
    /**
     * Interrupts one round, settles it and revokes its authority.
     *
     * Refuses `unknown_round` when nothing is running under that id in *this* process.
     */
    readonly stop: (
      roundId: string,
    ) => Effect.Effect<PlanRoundStopped, PlanRefused>;
    /**
     * Delivers a directive into the round this process is driving on one goal.
     *
     * **It claims the round as live before it prompts, and that claim is the whole of this
     * method's reason for existing.** DECISIONS.md §24.1 measured a harness that never
     * refuses a prompt — not for being busy and not for being finished — so prompting a
     * session whose round has just settled starts a **new execution** with no supervisor
     * watching it, no round record and no disposition. A `steer_planner` tool that simply
     * called `AgentHarness.prompt` would therefore turn a lost race into unsupervised work.
     *
     * So the round's own supervising fiber publishes a steerable entry when it is prompted
     * and withdraws it in its settling finalizer, both under a one-permit semaphore that
     * this method also takes. A steer that arrives while the round is settling **waits**
     * for the settlement rather than racing it, and then finds the entry gone and answers
     * `noLiveRound`; a steer that gets the permit first delivers, and the settlement that
     * was waiting behind it then interrupts the session as it always does. Neither order
     * produces work nothing is supervising.
     *
     * It does **not** record the steer. `plan.round.steered` is written by the goal agent's
     * tool, after this answers, because the receipt that makes a retry replay is keyed on
     * that agent's own operation id — see `mcp/goalTools.ts` for the ordering and why
     * delivery comes first.
     */
    readonly steer: (input: {
      readonly goalId: string;
      /** The operator's or the agent's words, as they are. Wrapped, not rewritten. */
      readonly directive: string;
      /** Defaults to `queued` everywhere; see {@link SteerUrgency}. */
      readonly urgency: SteerUrgency;
      /** Derived by the caller, so a retry cannot double-deliver. */
      readonly messageId: string;
      /**
       * The goal agent's own operation id: what keys the receipt of a steer this has to
       * queue (fix 2). Defaults to `messageId`.
       */
      readonly operationId?: string | undefined;
      /**
       * The goal-agent session that steers (slice 6a): a queued steer is recorded under its
       * caller scope. Defaults to the goal's own id, the session a goal had before 0011.
       */
      readonly goalSessionId?: string | undefined;
    }) => Effect.Effect<SteerAttempt, PlanRefused>;
    /** The rounds this process is supervising right now, from the fiber map itself. */
    readonly running: Effect.Effect<readonly RunningRound[]>;
    /**
     * Asks a round's running stage to wind down (slice 6d): its goal was paused, ended or
     * completed. The "Pause wind-down request" goes into the stage's session as a steer, and
     * no later stage of the round starts; a round between stages starts no more. Answers
     * when it was asked (the round's clock), or `undefined` when no such round runs here.
     */
    readonly windDown: (input: {
      readonly roundId: string;
      readonly why: WindDownWhy;
      readonly minutes: number;
    }) => Effect.Effect<number | undefined>;
    /**
     * Stops a round by force when its wind-down's window ran out (slice 6d): Stop round's
     * path, its stage recorded as force-stopped rather than stopped by the operator.
     */
    readonly forceStop: (roundId: string) => Effect.Effect<void>;
    /**
     * **Stop butler** (ST3c, B): ends a round's butler stage only. Its session is
     * interrupted and its row recorded `interrupted` with {@link STAGE_BUTLER_STOPPED} — not
     * finished — and the round carries on to its chain, whose main agent is told the butler
     * did not finish, so the notes wait for the next round's butler. Answers once the stage
     * has ended, from the moment the stage starts — its session opening or its tools being
     * registered included (fix 1, RV-B1). A stop racing the butler's own end is harmless:
     * the stage's row is written once, by whichever came first, and a stop that came second
     * refuses `butler_already_ended` (fix 1, RV-N2). Refuses `butler_not_running` when no
     * butler stage of that round is running in this process.
     */
    readonly stopButler: (roundId: string) => Effect.Effect<void, PlanRefused>;
  }
>()("bit/plan/PlanSupervisor") {
  /**
   * The plan supervisor over whichever harnesses a server configures.
   *
   * `FleetStore` is a requirement `RunSupervisor` does not have, and the reason is the
   * whole of slice 3: a worker runs in the operator's own folder, which arrives as a
   * string, and a round runs in a directory *we* lay out — so this is the first caller of
   * `ensurePlanningDirectory`, and the registry is the only thing that may answer where
   * that is.
   */
  static readonly layer: Layer.Layer<
    PlanSupervisor,
    never,
    | HarnessResolver
    | TargetStores
    | FleetStore
    | McpCredentials
    | McpCallCounter
    | WorkerEndpoints
    | RunNarrations
  > = Layer.effect(
    PlanSupervisor,
    // `Effect.suspend` for `RunSupervisor.layer`'s reason: `make` closes over this class
    // and this class's static initialiser names `make`.
    Effect.suspend(() => make()),
  );

  /**
   * The plan supervisor with the budget, or the settlement bound, set explicitly.
   *
   * `budget` is configuration `main.ts` reads from `PLANNER_ROUND_BUDGET`. `askTimeout`
   * exists for the reason `RunSupervisor.layerWith`'s does: ten seconds is right for an
   * operator and unusable for a suite that has to watch a shutdown *not* wait.
   */
  static readonly layerWith = (options: {
    readonly budget?: number | undefined;
    readonly askTimeout?: Duration.Input | undefined;
    readonly evaluatorWait?: Duration.Input | undefined;
  }): Layer.Layer<
    PlanSupervisor,
    never,
    | HarnessResolver
    | TargetStores
    | FleetStore
    | McpCredentials
    | McpCallCounter
    | WorkerEndpoints
    | RunNarrations
  > =>
    Layer.effect(
      PlanSupervisor,
      Effect.suspend(() => make(options)),
    );

  /**
   * A plan supervisor for a process that has no harness to drive.
   *
   * `RunSupervisor.unavailable`'s arrangement and its reason: a server whose configured
   * harness is missing still boots, still serves the browser, still sweeps the fleet and
   * still reconciles — including the round sweep, which needs no harness to record
   * `uncertain`. `running` is empty and `stop` refuses, both of which are true.
   */
  static readonly unavailable: Layer.Layer<PlanSupervisor> = Layer.succeed(
    PlanSupervisor,
    PlanSupervisor.of({
      start: () =>
        Effect.fail(
          new PlanRefused({
            reason: "no_harness",
            detail:
              "this server has no agent harness, so there is nothing to run a planner round in: either the harness HARNESS names could not be started, or it was switched off with HARNESS=0. Check that the harness is installed and authenticated, then restart.",
          }),
        ),
      stop: (roundId) =>
        Effect.fail(
          new PlanRefused({
            reason: "unknown_round",
            detail: `nothing is running under ${roundId}: this server has no agent harness, so it has opened no rounds`,
          }),
        ),
      // `noLiveRound` rather than `no_harness`, and it is the true answer: a server with no
      // harness is driving no round, which is exactly what a caller has to know to take
      // decision 12's other branch. That branch then refuses with `no_harness` from
      // `start`, which is where the fact belongs.
      steer: () => Effect.succeed({ _tag: "noLiveRound" }),
      running: Effect.succeed([]),
      windDown: () => Effect.succeed(undefined),
      forceStop: () => Effect.void,
      stopButler: (roundId) =>
        Effect.fail(
          new PlanRefused({
            reason: "butler_not_running",
            detail: `no butler is running under ${roundId}: this server has no agent harness, so it has opened no rounds`,
          }),
        ),
    }),
  );
}

/** One stage of a round's chain, as the supervisor runs it. */
interface StagePlan {
  /** The chain's stages are 1-based, in chain order; the butler's is {@link BUTLER_STAGE}. */
  readonly stage: number;
  readonly kind: StageKind;
  readonly agent: ChainAgent;
}

/** A stage's definition of bit's own, whose opening it is sent, by kind. An evaluator has fixed rules. */
const STAGE_OPENING_DEFINITION = {
  butler: BUTLER_DEFINITION_ID,
  challenger: CHALLENGER_DEFINITION_ID,
  main: MAIN_AGENT_DEFINITION_ID,
  fallback: MAIN_AGENT_DEFINITION_ID,
} as const satisfies Record<BriefedStage, string>;

/** What the round began in: its first stage, once prompted. */
interface FirstStage {
  readonly harnessSessionId: string;
  readonly instanceId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly promptChars: number;
}

/** What a stage is sent, before its session opens. */
interface PreparedStage {
  readonly _tag: "ready";
  /** The whole of it, as its row keeps it. */
  readonly prompt: string;
  readonly promptChars: number;
  /** For its system prompt; an evaluator's rules are fixed. */
  readonly opening: string;
  /** What `bit_read_task` answers; none for an evaluator, whose message is all. */
  readonly brief: string;
  readonly givenDrafts: number;
  readonly givenSuggestions: number;
  /** For an evaluator: whose run it reads, and the first part its message lacks. */
  readonly judges?:
    { readonly stage: number; readonly unreadFrom: number | null } | undefined;
}

/** What one stage came to. */
type StageResult =
  | { readonly _tag: "done" }
  | {
      readonly _tag: "skipped";
      readonly reason: string;
      /** The last error its session gave, when its session failed. */
      readonly error?: string | undefined;
    };

/** What a stage's narration said that its end is read from. */
interface StageReport {
  narrated: TerminalOutcome | undefined;
  /** The last error the harness gave. */
  error: string | undefined;
  /** The words of the last answer a safety filter stopped. */
  stopped: string | undefined;
}

/**
 * How long a stage waits for the narration of its session's end once the session is idle: a
 * stop or an error is told there, and the two arrive together.
 */
const NARRATED_END_WAIT = "500 millis";

/**
 * How long one run of the main agent evaluator may take (round fallback1): it reads one
 * message and answers once, and a round waits for it.
 */
const EVALUATOR_WAIT = "5 minutes";
/** An evaluator that gave no answer is run once more; then what was recorded stands. */
const EVALUATOR_TRIES = 2;

const make = Effect.fnUntraced(function* (options?: {
  readonly budget?: number | undefined;
  readonly askTimeout?: Duration.Input | undefined;
  readonly evaluatorWait?: Duration.Input | undefined;
}) {
  const evaluatorWait = options?.evaluatorWait ?? EVALUATOR_WAIT;
  const ceiling = options?.budget ?? DEFAULT_ROUND_BUDGET;
  const askTimeout = options?.askTimeout ?? SETTLEMENT_ASK_TIMEOUT;
  const resolver = yield* HarnessResolver;
  /**
   * What each running worker has done so far (goal-loop slice 5a), for the round briefing's
   * "Running now". Taken here, from the layer, because a round's briefing is built in the
   * caller's fiber — an HTTP request's, whose context does not carry it.
   */
  const activity = yield* Effect.serviceOption(WorkerActivity);
  const stores = yield* TargetStores;
  const fleet = yield* FleetStore;
  const credentials = yield* McpCredentials;
  /** Every live session's task and write gate (goal port slice F), when the process has it. */
  const tasks = Option.getOrUndefined(
    yield* Effect.serviceOption(SessionTasks),
  );
  const narrations = yield* RunNarrations;
  const calls = yield* McpCallCounter;
  const endpoints = yield* WorkerEndpoints;
  /** The goal agents' critical actions, withdrawn when the planner finishes a goal. */
  const criticalActions = yield* Effect.serviceOption(GoalCriticalActions);
  /** The goal loop's signals (slice 6c), when the process runs one. */
  const signals = yield* Effect.serviceOption(LoopSignals);
  /** bit's skills (thin briefing D6), handed to each stage's session as its role's. */
  const bitSkills = yield* optionalBitSkills;

  /** One entry per running round, owned by this layer's scope. See `run/supervisor.ts`. */
  const fibers = yield* FiberMap.make<string, void, unknown>();
  const fork = yield* FiberMap.runtime(fibers)<never>();

  /** What each round registers so `running` can answer without asking a fiber. */
  const supervised = new Map<string, RunningRound>();

  /** The goals a round is in flight on: one planner works one goal at a time. */
  const claimedGoals = new Map<
    string,
    { readonly roundId: string; readonly targetId: string }
  >();

  /**
   * The round a steer may reach, keyed by goal, with the lock that makes reaching it safe
   * (goal-loop slice 4a, fix 1: steers go to the main agent only).
   *
   * Registered when the round opens and withdrawn, under the lock, when its main agent's
   * stage ends or the round does. While challengers run, a steer is **queued** and the main
   * agent's opening carries it. Once the main agent has been prompted, a steer reaches its
   * session as before. A steer that lands while the main agent's message is being built is
   * queued too and delivered as a steer right after that message is accepted.
   *
   * **The queue is the store's** (fix 2): `round_steers` rows, written under this lock by
   * {@link steer}, so a stopped or killed server leaves them for the startup sweep to mark
   * not delivered rather than losing them. `taken` is the steers the main agent's opening
   * carries; they are delivered only once that opening is accepted.
   *
   * **A fallback main agent gets its own entry** (round fallback1), registered as its stage
   * begins, with `given`: every directive the main agent took. The fallback carries on the
   * work those were for, so its opening has them too. While an evaluator reads a run nobody
   * plans, and there is no live round to steer.
   */
  interface LiveRound {
    readonly roundId: string;
    readonly targetId: string;
    readonly lock: Semaphore.Semaphore;
    readonly store: ObservationStore["Service"];
    settled: boolean;
    taken: readonly {
      readonly messageId: string;
      readonly directive: string;
    }[];
    readonly given: string[];
    main:
      | {
          readonly harnessSessionId: string;
          readonly harness: AgentHarness["Service"];
          readonly report: StageReport;
        }
      | undefined;
  }
  const steerable = new Map<string, LiveRound>();

  /** Rounds a Stop round is interrupting, so a stage can say who stopped it. */
  const stopping = new Set<string>();
  /**
   * Stop butler (ST3c, B): the butler stage's own fiber, by round, while it runs, and
   * whether the operator stopped it — what its stage's records read.
   */
  const butlers = new Map<
    string,
    {
      readonly fiber: Fiber.Fiber<StageResult, never>;
      readonly store: ObservationStore["Service"];
      stopped: boolean;
    }
  >();
  const butlerStopped = (roundId: string): boolean =>
    butlers.get(roundId)?.stopped === true;

  const goalClaim = (
    goalId: string,
    claim: { readonly roundId: string; readonly targetId: string },
  ): Effect.Effect<PlanRefused | undefined> =>
    Effect.sync(() => {
      const held = claimedGoals.get(goalId);
      if (held !== undefined) {
        return new PlanRefused({
          reason: "goal_busy",
          detail: `round ${held.roundId} is already planning goal ${goalId} (target '${held.targetId}'). One planner round works a goal at a time: two rounds reading the same goal live would propose the same intents against the same untested dimensions. Stop that round, or wait for it to settle, and open this one after.`,
        });
      }
      claimedGoals.set(goalId, claim);
      return undefined;
    });

  const releaseGoal = (goalId: string, roundId: string): Effect.Effect<void> =>
    Effect.sync(() => {
      if (claimedGoals.get(goalId)?.roundId === roundId) {
        claimedGoals.delete(goalId);
      }
    });

  const settlements = new Map<string, RememberedSettlement>();
  const remember = (roundId: string, outcome: RememberedSettlement): void => {
    settlements.set(roundId, outcome);
    while (settlements.size > SETTLEMENT_MEMORY) {
      const oldest = settlements.keys().next().value;
      if (oldest === undefined) break;
      settlements.delete(oldest);
    }
  };

  /**
   * Reads one stage's narration until it is interrupted or the stream dies, publishing onto
   * the in-process bus under the round. Not what decides the stage: it records the terminal
   * outcome it sees, which `roundSettlementFor` ranks behind the harness's own answer.
   */
  const narrateStage = Effect.fnUntraced(function* (
    harness: AgentHarness["Service"],
    store: ObservationStore["Service"],
    round: {
      readonly roundId: string;
      readonly targetId: string;
      readonly stage: number;
    },
    harnessSessionId: string,
    report: StageReport,
  ) {
    const { roundId, targetId, stage } = round;
    const outcome = yield* Effect.result(
      Stream.runForEach(harness.sessionEvents(harnessSessionId), (entry) =>
        Effect.andThen(
          narratesOnSharedBus(entry)
            ? narrations.publish({
                targetId,
                subject: { _tag: "round", roundId },
                harnessSessionId,
                entry,
              })
            : Effect.void,
          Effect.suspend(() => {
            if (entry.detail._tag === "error")
              report.error = entry.detail.message;
            const words = entry.safetyStop;
            if (words !== undefined) report.stopped = words;
            if (entry.outcome !== undefined) report.narrated = entry.outcome;
            // On the row at once: the supervisor reads it once the stage has ended, the
            // store when the round settles, and a server that dies keeps it.
            return words === undefined
              ? Effect.void
              : store
                  .recordSafetyStop(roundId, stage, { at: entry.at, words })
                  .pipe(
                    Effect.catch((failure) =>
                      Effect.logError(
                        "a safety filter stopped a planner stage's answer, and that could not be recorded",
                        {
                          roundId,
                          stage,
                          detail: failure.message,
                          cause: failure,
                        },
                      ),
                    ),
                    Effect.uninterruptible,
                  );
          }),
        ),
      ),
    );
    if (outcome._tag === "Failure") {
      yield* Effect.logWarning(
        "a planner stage's narration stream ended; the stage is still settled from the harness's own answer",
        { roundId, harnessSessionId, detail: outcome.failure.message },
      );
    }
  });

  /**
   * The steers queued for a round's main agent, read under the lock for its opening. They
   * stay `queued` in the store until the opening is accepted: an opening that is refused or
   * never sent delivered nothing, and the round's end marks them not delivered.
   */
  const takeQueuedSteers = (
    goalId: string,
    roundId: string,
  ): Effect.Effect<readonly string[]> => {
    const live = steerable.get(goalId);
    if (live === undefined || live.roundId !== roundId)
      return Effect.succeed([]);
    return Semaphore.withPermit(live.lock)(
      Effect.gen(function* () {
        const read = yield* Effect.result(live.store.queuedSteersOf(roundId));
        if (read._tag === "Failure") {
          yield* Effect.logWarning(
            "the steers queued for a round's main agent could not be read for its opening; they are sent as steers once it is prompted",
            { roundId, detail: read.failure.message },
          );
          return [];
        }
        live.taken = read.success;
        return [...live.given, ...read.success.map((steer) => steer.directive)];
      }),
    );
  };

  /** Everything a round's stages share, fixed when the round is opened. */
  interface RoundContext {
    readonly input: PlanInput;
    readonly roundId: string;
    readonly chain: RoundChain;
    readonly budget: number;
    readonly stages: readonly StagePlan[];
    /** The main agent's harness, or why it is not ready: the fallback then plans alone. */
    readonly mainHarness:
      | { readonly _tag: "ready"; readonly harness: ResolvedHarness }
      | { readonly _tag: "down"; readonly why: string };
    /** Why the fallback is skipped as the round opens, when it is set and cannot stand in. */
    readonly fallbackUnusable: string | undefined;
    /**
     * The main agent's briefing, its opening as the first section (goal port G2). Built
     * when the round opens and **again once its butler's stage has ended** (surface tree
     * ST3b-1), so it is not `readonly`: see {@link rebrief}.
     */
    briefing: string;
    /** The same briefing with a challenger's opening (goal port G2). */
    challengerBriefing: string;
    /** Both again with the execution contexts as they stand now: see {@link refreshContexts}. */
    withContexts: PreparedGoalBriefing["withContexts"];
    /**
     * The butler's inbox (surface tree ST3b-1), or `undefined` when it had nothing in it as
     * the round opened — no worker of the goal running, no note waiting — and the butler's
     * stage is therefore not run.
     */
    readonly butlerInbox: string | undefined;
    /** The briefing's ceiling, for building it again after the butler. */
    readonly briefingMaxChars: number;
    /**
     * The planner notes the briefing listed (goal-loop slice 4b): `openRound` makes those
     * still waiting the round's set, so a note sent after this briefing was built waits for
     * the next round.
     */
    readonly notes: readonly string[];
    /**
     * The worker skills the target offers (findings loop F3), for the main agent's index:
     * what its `create_exploration_intent` may name in `worker_skills`.
     */
    readonly workerSkills: readonly WorkerSkillLine[];
    readonly briefs: {
      readonly first: PromptTemplate;
      readonly later: PromptTemplate;
    };
    /**
     * Why the round started and what changed since the goal's previous round (goal-loop
     * slice 6c), rendered: the main agent's trigger opening then the "what changed" block
     * (`main`), and the block alone for a challenger (`challenger`).
     */
    readonly opening: {
      readonly main: string;
      readonly challenger: string;
      /**
       * The "what changed" block's content, read once when the round opened: the opening
       * is rendered again after the butler ({@link rebrief}) over the same block, so the
       * boundary it is measured from does not move.
       */
      readonly whatChanged: WhatChanged;
      /** Where the graph stood before the opening and briefing were read (G2 fix 2). */
      readonly briefedAt: { readonly sequence: number; readonly at: number };
    };
    /** What started it, for its row. */
    readonly trigger: {
      readonly startedBy: RoundTrigger;
      readonly intentIds: readonly string[];
    };
    /**
     * Credentials this round's stages had revoked as their scopes closed. A stage's grant
     * dies with its stage, before the round settles, so a stop reports these plus whatever
     * the settlement itself revoked.
     */
    readonly revoked: { count: number };
    /**
     * The round's wind-down (slice 6d): set once its goal's wind-down asked it, under
     * {@link RoundContext.windLock}; no stage starts after it. `stage` is the stage now
     * prompted, which the request goes into.
     */
    readonly wind: {
      asked:
        | {
            readonly why: WindDownWhy;
            readonly at: number;
            readonly minutes: number;
          }
        | undefined;
      delivered: boolean;
      stage:
        | {
            readonly harness: AgentHarness["Service"];
            readonly sessionId: string;
            readonly stage: number;
          }
        | undefined;
    };
    readonly windLock: Semaphore.Semaphore;
  }

  /** Every round this process drives, by id, for its wind-down (slice 6d). */
  const contexts = new Map<string, RoundContext>();
  /** Rounds being stopped by force: their stage reads "force-stopped" (slice 6d). */
  const forced = new Set<string>();

  /**
   * Sends the wind-down request into the stage now prompted, under the round's wind lock,
   * once: a failure is logged, and the window's force-stop follows.
   */
  const deliverWindDown = (ctx: RoundContext): Effect.Effect<void> =>
    Effect.gen(function* () {
      const asked = ctx.wind.asked;
      const stage = ctx.wind.stage;
      if (asked === undefined || stage === undefined || ctx.wind.delivered)
        return;
      ctx.wind.delivered = true;
      const store = yield* stores.open(ctx.input.targetId);
      const template = yield* briefText(
        store,
        ctx.input.targetId,
        "pause-wind-down-request",
      );
      const message = windDownRequestMessage(template, {
        why: asked.why,
        minutes: asked.minutes,
        role: "planner",
      });
      const sent = yield* Effect.result(
        stage.harness
          .prompt(stage.sessionId, message, {
            _tag: "steer",
            urgency: "preemptive",
            messageId: `${ctx.roundId}-s${String(stage.stage)}-wind-down`,
          })
          .pipe(Effect.timeout(askTimeout)),
      );
      if (sent._tag === "Failure")
        yield* Effect.logWarning(
          "a planner stage would not take its wind-down request; it is stopped when the window runs out",
          {
            roundId: ctx.roundId,
            stage: stage.stage,
            detail: String(sent.failure),
          },
        );
      yield* store
        .recordRoundWindDown({ roundId: ctx.roundId, why: asked.why, message })
        .pipe(Effect.ignore);
      yield* Effect.logInfo("a planner round's stage was asked to wind down", {
        roundId: ctx.roundId,
        stage: stage.stage,
        why: asked.why,
        delivered: sent._tag === "Success",
      });
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logError("a planner stage's wind-down request failed", {
          roundId: ctx.roundId,
          cause,
        }),
      ),
    );

  /**
   * Runs one stage to its end and says what it came to. Never fails: every failure is the
   * stage's `skipped`, with the reason on its row. Interruption — Stop round, shutdown —
   * passes through, after the stage's own finalizer has interrupted and ended its session.
   */
  const runStage = (
    ctx: RoundContext,
    store: ObservationStore["Service"],
    authority: { readonly writeFence: number },
    plan: StagePlan,
    current: { harnessSessionId: string | null },
    onPrompted: (first: FirstStage) => Effect.Effect<void>,
  ): Effect.Effect<StageResult> => {
    const { input, roundId } = ctx;
    /**
     * Skips the stage, saying why. `refused` is the harness's refusal when its session would
     * not open or take its message (er fix 1, M3): handed to the error reporter with the
     * line, tagged as the harness's, on `on`.
     */
    const skip = (
      reason: string,
      refused?: {
        readonly on: string;
        readonly failure: { readonly _tag: string };
      },
      error?: string,
    ): Effect.Effect<StageResult> =>
      Effect.gen(function* () {
        yield* logRefusedOpen(
          "a planner stage was skipped",
          {
            roundId,
            stage: plan.stage,
            definitionId: plan.agent.definitionId,
            reason,
          },
          refused?.on ?? "",
          refused?.failure,
        );
        yield* Effect.ignore(
          store.finishStage(roundId, plan.stage, "skipped", reason),
        );
        return {
          _tag: "skipped",
          reason,
          ...(error === undefined ? {} : { error }),
        } as const;
      });

    const body = Effect.gen(function* () {
      // The goal is winding down (slice 6d): a stage not started yet opens nothing. (Checked
      // again right before its prompt, for a wind-down that lands while it is being built.)
      if (ctx.wind.asked !== undefined)
        return yield* skip(windDownSkip(ctx.wind.asked.why));
      // 1. Its agent from the target's loaded set
      // (goal port slice F): the persona goes into its system prompt. A name the set no
      // longer holds is skipped by name, never replaced by another agent.
      const agent = yield* Effect.result(
        agentNamed(
          store,
          input.targetId,
          plan.agent.definitionId,
          stageRole(plan.kind),
        ),
      );
      if (agent._tag === "Failure") return yield* skip(agent.failure.message);

      // 2. Where it runs.
      let resolved: ResolvedHarness;
      // The butler's pill was resolved when the round opened — its own, or the main
      // agent's — and is resolved to a harness here like a challenger's: one that cannot
      // be had skips the butler, it does not refuse the round.
      if (plan.kind === "main") {
        if (ctx.mainHarness._tag === "down")
          return yield* skip(
            `its harness could not be used: ${ctx.mainHarness.why}`,
          );
        resolved = ctx.mainHarness.harness;
      } else {
        const chosen = yield* Effect.result(
          resolver.resolve(pillInstanceId(plan.agent.pill)),
        );
        // The failure names the instance (`harness '<id>': …`): a removed or down instance
        // is skipped by name, never swapped for another (D3).
        if (chosen._tag === "Failure")
          return yield* skip(
            `its harness could not be used: ${chosen.failure.message}`,
          );
        resolved = chosen.success;
      }
      const harness = resolved.harness;
      const model =
        plan.kind === "main" && input.model !== undefined
          ? input.model
          : (plan.agent.pill.model ?? harness.instance.defaultModel);
      // Against the harness's answer of the last few seconds (fuq, R1-L2), as every other
      // session start resolves its level: not whatever the instance last heard.
      yield* askModels(harness);
      const thinking = thinkingOptions(
        harness,
        model,
        plan.agent.pill.thinking,
      );
      if (thinking.dropped.length > 0) {
        yield* Effect.logWarning(
          "a planner stage's thinking level is not one its model offers; it runs without one",
          { roundId, stage: plan.stage, model, dropped: thinking.dropped },
        );
      }
      const provenance = harness.modelProvenance(model);
      /** Where it ran, for a skip's sentence: the instance and the model, by id. */
      const ranOn = `'${harness.instance.instanceId}' on model '${model}'`;

      const kind = plan.kind;
      const prepared: PreparedStage | StageResult = yield* kind === "evaluator"
        ? Effect.gen(function* () {
            // 3. The whole run it looks at, read back from the harness that ran it, and
            // nothing else (round fallback1): from what bit sent that agent to its last word.
            const judged = (yield* store.roundStages(roundId))
              .filter(
                (stage) =>
                  stage.stage < plan.stage && plansTheRound(stage.kind),
              )
              .at(-1);
            if (judged === undefined)
              return yield* skip("there is no run for it to look at");
            const transcript = yield* readMainTranscript(resolver, judged, {
              sent: yield* store.stageMessage(roundId, judged.stage),
            });
            if (transcript.missing !== null)
              return yield* skip(
                `the run it looks at could not be read: ${transcript.missing}`,
              );
            const given = givenOf(
              transcript.lines,
              transcriptRoom(
                harness.instance.models.find((each) => each.id === model)
                  ?.contextLimit,
              ),
            );
            const prompt = evaluationMessage({
              judged: judged.kind === "fallback" ? "fallback" : "main",
              transcript: given,
            });
            return {
              _tag: "ready",
              prompt,
              promptChars: prompt.length,
              opening: "",
              brief: "",
              givenDrafts: 0,
              givenSuggestions: 0,
              judges: {
                stage: judged.stage,
                unreadFrom: given.left === 0 ? null : given.lines.length,
              },
            } satisfies PreparedStage as PreparedStage;
          })
        : Effect.gen(function* () {
            // 3. What earlier stages left it, and the target's facts and scope as they stand now (findings
            // loop F2): read as the stage's prompt is built, so a fact approved while an earlier
            // stage ran is in this one's. A stage is never run without them.
            const earlier = yield* Effect.result(
              Effect.all({
                stages: store.roundStages(roundId),
                drafts: store.roundDrafts(roundId),
                facts: store.approvedFactsAt(input.targetId),
                // And the scope with what agents may do with a reached service (round contexts4):
                // an option set while an earlier stage ran holds for this one.
                scope: readScopeBlock(store, input.targetId, "planner"),
              }),
            );
            if (earlier._tag === "Failure")
              return yield* skip(
                `the earlier stages' drafts, or the target's facts or scope, could not be read: ${earlier.failure.message}`,
              );
            // The stages that draft: not the butler, which runs before the chain, nor the main
            // agent, whose run its fallback is told of in words of its own.
            const before = earlier.success.stages.filter(
              (stage) =>
                stage.stage < plan.stage && stage.kind === "challenger",
            );
            const handed: StageDrafts[] = before.map((stage) => ({
              stage: stage.stage,
              definitionId: stage.definitionId,
              skipped:
                stage.status === "skipped"
                  ? (stage.failure ?? "it failed")
                  : undefined,
              drafts: earlier.success.drafts
                // The fallback gets the drafts as they stand: what became an intent or was
                // closed is in what it is told of the main agent's run.
                .filter(
                  (draft) =>
                    draft.stage === stage.stage &&
                    (kind !== "fallback" || draft.intentId === null),
                )
                .map((draft) => ({
                  draftId: draft.draftId,
                  thesis: draft.thesis,
                  conditions: draft.conditions,
                  requests: draft.requests,
                  whyNew: draft.whyNew,
                  sideQuestWhy: draft.sideQuestWhy,
                  suggestions: draft.suggestions.map((suggestion) => ({
                    stage: suggestion.stage,
                    text: suggestion.text,
                  })),
                })),
            }));
            const givenDrafts = handed.reduce(
              (sum, stage) => sum + stage.drafts.length,
              0,
            );
            const givenSuggestions = earlier.success.drafts.reduce(
              (sum, draft) => sum + draft.suggestions.length,
              0,
            );
            const first = kind === "butler" || before.length === 0;
            if (kind !== "butler") yield* refreshContexts(ctx, store);
            // The steers queued while the challengers ran, taken under the lock for the main
            // agent's opening. One that lands after this is delivered once it is prompted.
            const queuedSteers = plansTheRound(kind)
              ? yield* takeQueuedSteers(input.goalId, roundId)
              : [];
            const main = earlier.success.stages.find(
              (stage) => stage.kind === "main",
            );
            const mainRun =
              kind === "fallback" && main !== undefined
                ? yield* Effect.result(
                    Effect.map(
                      Effect.all({
                        records: store.mainAgentRecords({
                          targetId: input.targetId,
                          roundId,
                        }),
                        wrote: mainAgentReplies(resolver, main),
                        // What it decided for the operator, in YOLO mode (round yolo1).
                        decided: Effect.map(
                          store.decisionsOf(input.goalId),
                          (made) =>
                            made.filter(
                              (each) =>
                                each.roundId === roundId &&
                                each.agent === "main",
                            ),
                        ),
                      }),
                      (did) => mainAgentRun({ main, ...did }),
                    ),
                  )
                : undefined;
            if (mainRun?._tag === "Failure")
              return yield* skip(
                `what the main agent recorded could not be read: ${mainRun.failure.message}`,
              );
            // The drafts fitted to what the stage's task has left (ST4b, ST3c review 2 RV2-L1).
            const message = stageMessageWithDrafts(
              {
                opening: yield* definitionText(
                  store,
                  input.targetId,
                  STAGE_OPENING_DEFINITION[kind],
                  "opening",
                ),
                brief: first ? ctx.briefs.first : ctx.briefs.later,
              },
              {
                role: kind,
                first,
                round: {
                  goalId: input.goalId,
                  budget: ctx.budget,
                  briefing: plansTheRound(kind)
                    ? ctx.briefing
                    : kind === "butler"
                      ? (ctx.butlerInbox ?? "")
                      : ctx.challengerBriefing,
                  scopeBlock: earlier.success.scope.block,
                  // Only who plans the round carries the goal agent's directive: it is the one
                  // that acts on it.
                  directive: plansTheRound(kind) ? input.directive : undefined,
                  queuedSteers,
                  // The index of worker skills is for the stage that creates intents.
                  workerSkills: kind === "butler" ? [] : ctx.workerSkills,
                  facts: earlier.success.facts.facts,
                  // The round's opening is the briefing's first section (goal port G2), not a
                  // block before it.
                  roundOpening: undefined,
                },
                challenger:
                  kind === "challenger"
                    ? { stage: plan.stage, challengerBrief: plan.agent.brief }
                    : undefined,
                mainRun: mainRun?.success,
              },
              handed,
            );
            return {
              _tag: "ready",
              prompt: message.prompt,
              promptChars: message.promptChars,
              opening: message.opening ?? "",
              brief: message.brief ?? "",
              givenDrafts,
              givenSuggestions,
            } satisfies PreparedStage as PreparedStage;
          });
      if (prepared._tag !== "ready") return prepared;

      // 4. The row first, then the session it names.
      const sessionId = harness.newSessionId();
      const started = yield* Effect.result(
        store.startStage(roundId, plan.stage, {
          harnessSessionId: sessionId,
          instanceId: harness.instance.instanceId,
          // What its session is started with below (Follow-ups L, fuh R1-L3).
          permissions: permissionsOn(
            stageRole(plan.kind),
            harness.instance.driver,
          ),
          providerId: provenance.providerId,
          modelId: provenance.modelId,
          thinking: thinking.options?.[0]?.value ?? null,
          message: prepared.prompt,
          givenDrafts: prepared.givenDrafts,
          givenSuggestions: prepared.givenSuggestions,
        }),
      );
      if (started._tag === "Failure")
        return yield* skip(
          `its row could not be written: ${started.failure.message}`,
        );
      if (!started.success)
        return yield* skip("the round was no longer running");
      current.harnessSessionId = sessionId;
      const held = supervised.get(roundId);
      if (held !== undefined)
        supervised.set(roundId, {
          ...held,
          harnessSessionId: sessionId,
          stage: plan.stage,
        });

      const urls = yield* endpoints.urls;
      const stageId = `${roundId}-s${String(plan.stage)}`;
      const directory = yield* Effect.result(
        roleDirectory({
          ensure: fleet.ensurePlanningDirectory(input.targetId, stageId),
          workspace: input.workspace,
        }),
      );
      if (directory._tag === "Failure")
        return yield* skip(
          `its planning directory could not be used: ${directory.failure.message}`,
        );
      const planning: RoleDirectory = directory.success;

      const created = yield* Effect.result(
        harness.createSession({
          title: `${input.title} · stage ${String(plan.stage)}`,
          model,
          directory: planning,
          sessionId,
          // The main agent runs with full permissions and a challenger does not (slice
          // 6b): the stage's role decides, through the role list's one map.
          permissions: sessionPermissions(stageRole(plan.kind)),
          // Its role's skills, the folder checked against the build first (thin
          // briefing D6): a main agent's `close_draft` brings closing-a-draft. The main
          // agent is also handed the target's planner skills (findings loop F3); a
          // challenger gets none of the operator's.
          skills: yield* sessionSkills(bitSkills, stores, {
            role: stageRole(plan.kind),
            targetId: input.targetId,
          }),
          // Its persona, bit's opening for its role as the protocol, and the task pointer
          // (slice F); the briefing is its task, read through `bit_read_task`.
          // The builder Target settings' preview renders part 1 with (fix 1, L3).
          systemPrompt: roleSystemPrompt(
            agent.success.persona,
            kind === "evaluator"
              ? { role: "main_evaluator" }
              : {
                  role: stageRole(kind),
                  opening: prepared.opening,
                  ...(ctx.chain.yolo === true ? { yolo: true } : {}),
                  ...(kind === "fallback" ? { fallback: true } : {}),
                },
          ),
          ...(thinking.options === undefined
            ? {}
            : { options: thinking.options }),
        }),
      );
      if (created._tag === "Failure")
        return yield* skip(
          `its session on ${ranOn} would not open: ${created.failure.message}`,
          { on: harness.instance.instanceId, failure: created.failure },
        );
      const session = created.success;
      if (session.id !== sessionId) {
        yield* Effect.logWarning(
          "the harness did not honour the session id it was handed; rebinding the stage to the id it chose",
          { asked: sessionId, got: session.id },
        );
        yield* Effect.ignore(
          store.bindStageSession(roundId, plan.stage, session.id),
        );
        current.harnessSessionId = session.id;
      }
      // Released last: the session is ended properly whatever the stage came to, after its
      // registration is withdrawn and its credential revoked (finalizers run in reverse).
      yield* Effect.addFinalizer(() =>
        Effect.ignore(
          harness.endSession(session).pipe(Effect.timeout(askTimeout)),
        ),
      );

      // 5. Its own credential, for its own endpoint, revoked when this scope closes.
      const round = {
        targetId: input.targetId,
        goalId: input.goalId,
        roundId,
        roundFence: authority.writeFence,
      };
      const yolo = ctx.chain.yolo === true ? { yolo: true as const } : {};
      const credential = yield* credentials.issue(
        kind === "butler"
          ? { _tag: "butler", ...round, ...yolo }
          : kind === "challenger"
            ? { _tag: "challenger", ...round, stage: plan.stage }
            : prepared.judges !== undefined
              ? {
                  _tag: "evaluator",
                  ...round,
                  judges: prepared.judges.stage,
                  unreadFrom: prepared.judges.unreadFrom,
                }
              : {
                  _tag: "round",
                  ...round,
                  ...(kind === "fallback" ? { fallback: true as const } : {}),
                  ...yolo,
                },
      );
      // Counted when this scope closes, beside the revocation the mint registered.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ctx.revoked.count += 1;
        }),
      );
      // The same name in every round, so the next round of this kind finds its tools and
      // system prompt in the prompt cache; the credential is what names this round.
      const serverName = plannerStageServerName(plan.kind);
      const registered = yield* Effect.result(
        Effect.acquireRelease(
          // Interruptible, unlike an acquire's default (ST3c fix 1, RV-B1): a stop while a
          // harness is slow to take the registration ends the stage then — its session is
          // ended and the credential behind the registration revoked either way.
          Effect.interruptible(
            harness.registerMcpServer(session.id, serverName, {
              url:
                plan.kind === "main"
                  ? urls.plannerMcp
                  : plan.kind === "fallback"
                    ? urls.fallbackMcp
                    : plan.kind === "butler"
                      ? urls.butlerMcp
                      : plan.kind === "evaluator"
                        ? urls.evaluatorMcp
                        : urls.challengerMcp,
              headers: {
                authorization: Redacted.make(
                  `Bearer ${Redacted.value(credential.token)}`,
                ),
              },
              directory: planning,
            }),
          ),
          () =>
            harness
              .unregisterMcpServer(session.id, serverName)
              .pipe(
                Effect.catch((failure) =>
                  Effect.logWarning(
                    "a harness would not take back a stage's MCP registration; the credential behind it is revoked either way",
                    { roundId, server: serverName, detail: failure.message },
                  ),
                ),
              ),
        ),
      );
      if (registered._tag === "Failure")
        return yield* skip(
          `its tools could not be registered: ${registered.failure.message}`,
        );

      // Stop round, or a shutdown, while this stage runs: interrupt its session and record
      // the stage interrupted, before the registration, credential and session go.
      yield* Effect.addFinalizer((exit) =>
        Exit.hasInterrupts(exit)
          ? Effect.gen(function* () {
              const asked = yield* Effect.result(
                harness
                  .interruptSession(session.id)
                  .pipe(Effect.timeout(askTimeout)),
              );
              yield* Effect.logInfo(
                "asked the harness to interrupt a planner stage",
                {
                  roundId,
                  stage: plan.stage,
                  harnessSessionId: session.id,
                  harnessInterrupted:
                    asked._tag === "Success"
                      ? asked.success
                      : `could not ask: ${asked.failure.message}`,
                },
              );
              // A Stop butler alone is recorded in one place, by the butler's own fiber
              // ({@link runButlerStage}), which also covers a stop before this finalizer
              // exists (ST4b; ST3c review 2, simplicity). The row then reads it after the
              // session's close grace, about a second later than this finalizer could.
              const reason = forced.has(roundId)
                ? STAGE_FORCE_STOPPED
                : stopping.has(roundId)
                  ? STAGE_STOPPED_BY_OPERATOR
                  : plan.kind === "butler" && butlerStopped(roundId)
                    ? undefined
                    : STAGE_STOPPED_BY_SERVER;
              if (reason !== undefined)
                yield* Effect.ignore(
                  store.finishStage(roundId, plan.stage, "interrupted", reason),
                );
            })
          : Effect.void,
      );

      const report: StageReport = {
        narrated: undefined,
        error: undefined,
        stopped: undefined,
      };
      const narrator = yield* Effect.forkChild(
        narrateStage(
          harness,
          store,
          { roundId, targetId: input.targetId, stage: plan.stage },
          session.id,
          report,
        ),
      );

      // Its task, held for `bit_read_task` while this stage's scope lasts (slice F). A new
      // revision is told by the gate's refusal alone (`agent/sessionTasks.ts`, fix 1 M1).
      if (tasks !== undefined && kind !== "evaluator") {
        const key =
          plan.kind === "main"
            ? `round:${roundId}`
            : plan.kind === "fallback"
              ? `fallback:${roundId}`
              : plan.kind === "butler"
                ? `butler:${roundId}`
                : `challenger:${roundId}:${String(plan.stage)}`;
        const briefing = prepared.brief;
        yield* Effect.acquireRelease(
          tasks.register({
            key,
            role: kind,
            // The butler's task is its inbox alone, at one revision (`taskContent.ts`).
            read:
              kind === "butler"
                ? butlerTask(store, {
                    goalId: input.goalId,
                    roundId,
                    stage: plan.stage,
                    briefing,
                  })
                : plannerTask(store, {
                    role: kind,
                    goalId: input.goalId,
                    roundId,
                    stage: plan.stage,
                    briefing,
                  }),
          }),
          (registration) => registration.release,
        );
      }

      // The goal is winding down (slice 6d): a stage not yet prompted does not start. Read
      // afresh — a wind-down may have landed while this stage was being built.
      const askedSince = windAskedOf(ctx);
      if (askedSince !== undefined)
        return yield* skip(windDownSkip(askedSince.why));

      // 6. The prompt — a trigger pointing at its task (slice F), or an evaluator's whole
      // message. Never resubmitted.
      const prompted = yield* Effect.result(
        harness.prompt(
          session.id,
          kind === "evaluator"
            ? prepared.prompt
            : taskReadyMessage(STAGE_MESSAGE_KIND[kind]),
        ),
      );
      if (prompted._tag === "Failure")
        return yield* skip(
          `${ranOn} would not take its message: ${prompted.failure.message}`,
          { on: harness.instance.instanceId, failure: prompted.failure },
        );
      // The stage a wind-down reaches (slice 6d), and the request at once when one came while
      // its prompt was being taken. An evaluator has nothing to wrap up: it gives its one
      // answer, which lets an end that is already recorded stand.
      if (kind !== "evaluator")
        yield* Semaphore.withPermit(ctx.windLock)(
          Effect.andThen(
            Effect.sync(() => {
              ctx.wind.stage = {
                harness,
                sessionId: session.id,
                stage: plan.stage,
              };
            }),
            deliverWindDown(ctx),
          ),
        );
      yield* Effect.addFinalizer(() =>
        Semaphore.withPermit(ctx.windLock)(
          Effect.sync(() => {
            ctx.wind.stage = undefined;
          }),
        ),
      );

      const live = steerable.get(input.goalId);
      if (
        // The main agent, or its fallback when the main agent was never prompted.
        plansTheRound(plan.kind) &&
        live !== undefined &&
        live.roundId === roundId
      ) {
        // The main agent is prompted: from now on a steer reaches its session. The steers
        // its opening carried are delivered now that the opening was accepted, and those
        // that landed while its message was being built are sent as steers, in order.
        yield* Semaphore.withPermit(live.lock)(
          Effect.gen(function* () {
            live.main = { harnessSessionId: session.id, harness, report };
            live.given.push(...live.taken.map((steer) => steer.directive));
            const carried = live.taken.map((steer) => steer.messageId);
            live.taken = [];
            const delivered = yield* Effect.result(
              store.markSteersDelivered(roundId, carried, "opening"),
            );
            if (delivered._tag === "Failure")
              yield* Effect.logError(
                "steers the main agent's opening carried could not be marked delivered; the startup sweep will call them not delivered although the agent has them",
                {
                  roundId,
                  detail: delivered.failure.message,
                  cause: delivered.failure,
                },
              );
            const left = yield* Effect.result(store.queuedSteersOf(roundId));
            if (left._tag === "Failure") {
              yield* Effect.logError(
                "steers queued while the main agent's message was built could not be read; the round's end marks them not delivered",
                { roundId, detail: left.failure.message, cause: left.failure },
              );
              return;
            }
            for (const late of left.success) {
              if (carried.includes(late.messageId)) continue;
              const sent = yield* Effect.result(
                harness.prompt(session.id, steerMessage(late.directive), {
                  _tag: "steer",
                  urgency: late.urgency,
                  messageId: late.messageId,
                }),
              );
              if (sent._tag === "Failure") {
                yield* Effect.logWarning(
                  "a steer queued for the main agent could not be delivered",
                  {
                    roundId,
                    messageId: late.messageId,
                    detail: sent.failure.message,
                  },
                );
                const marked = yield* Effect.result(
                  store.markSteersNotDelivered({
                    roundId,
                    reason: "harness_refused",
                    messageIds: [late.messageId],
                  }),
                );
                if (marked._tag === "Failure")
                  yield* Effect.logError(
                    "a steer the harness refused could not be marked not delivered; the startup sweep will mark it",
                    {
                      roundId,
                      messageId: late.messageId,
                      detail: marked.failure.message,
                      cause: marked.failure,
                    },
                  );
              } else {
                live.given.push(late.directive);
                const marked = yield* Effect.result(
                  store.markSteersDelivered(roundId, [late.messageId], "late"),
                );
                if (marked._tag === "Failure")
                  yield* Effect.logError(
                    "a late steer reached the main agent but could not be marked delivered; the startup sweep will call it not delivered although the agent has it",
                    {
                      roundId,
                      messageId: late.messageId,
                      detail: marked.failure.message,
                      cause: marked.failure,
                    },
                  );
              }
            }
          }),
        );
        // Withdrawn under the lock before anything else this scope releases: once the main
        // agent's stage ends, nothing will read a steer, so it answers "no live round".
        yield* Effect.addFinalizer(() =>
          Semaphore.withPermit(live.lock)(
            Effect.sync(() => {
              live.settled = true;
              live.main = undefined;
              if (steerable.get(input.goalId) === live)
                steerable.delete(input.goalId);
            }),
          ),
        );
      }
      yield* onPrompted({
        harnessSessionId: session.id,
        instanceId: harness.instance.instanceId,
        providerId: provenance.providerId,
        modelId: provenance.modelId,
        promptChars: prepared.promptChars,
      });

      const waiting = Effect.result(harness.waitForIdle(session.id));
      const waited = yield* prepared.judges === undefined
        ? waiting
        : Effect.flatMap(
            Effect.timeoutOption(waiting, evaluatorWait),
            Option.match({
              onSome: Effect.succeed,
              // Closing its scope ends the session. What it answered, if it did, counts.
              onNone: () =>
                Effect.as(
                  Effect.ignore(
                    harness
                      .interruptSession(session.id)
                      .pipe(Effect.timeout(askTimeout)),
                  ),
                  undefined,
                ),
            }),
          );
      if (prepared.judges !== undefined) {
        const { stage } = prepared.judges;
        const answered =
          (yield* store.roundStages(roundId)).find(
            (each) => each.stage === stage,
          )?.check != null;
        if (answered) {
          yield* Fiber.interrupt(narrator);
          yield* store.finishStage(roundId, plan.stage, "done", null);
          return { _tag: "done" } as const;
        }
        if (waited === undefined)
          return yield* skip(
            `its session on ${ranOn} gave no answer in the time it has`,
          );
      }
      if (waited === undefined)
        return yield* skip("its session was not waited for");
      // Its last entries say whether a filter stopped it, or which error ended it.
      yield* Effect.sleep("10 millis").pipe(
        Effect.repeat({ while: () => report.narrated === undefined }),
        Effect.timeoutOption(NARRATED_END_WAIT),
      );
      yield* Fiber.interrupt(narrator);
      const end: SupervisionEnd =
        waited._tag === "Failure"
          ? { _tag: "waitFailed", detail: waited.failure.message }
          : { _tag: "waited" };
      const asked = yield* Effect.result(
        Effect.timeout(harness.sessionStatus(session.id), askTimeout),
      );
      // An attempt's table, not a round's: for a round "failed" still means it ran and
      // settled, but a stage whose session failed (a model that refused, a provider error)
      // produced nothing to carry on from, so it is skipped. Only `succeeded` is done.
      const verdict = settlementFor({
        end,
        narrated: report.narrated,
        harness: asked._tag === "Success" ? asked.success.outcome : undefined,
      });
      if (verdict === "succeeded" && prepared.judges !== undefined)
        return yield* skip(
          `its session on ${ranOn} ended without an answer${yield* whyNoVerdict(harness.messages(session.id))}`,
        );
      if (verdict !== "succeeded")
        return yield* skip(
          report.stopped !== undefined
            ? `${STOPPED_BY_SAFETY_FILTER}, on ${ranOn}: ${report.stopped}`
            : verdict === "failed"
              ? `its session on ${ranOn} failed — the harness reported an error; its transcript says which`
              : `its session on ${ranOn} ended ${verdict === "uncertain" ? "without a definite outcome" : verdict}${waited._tag === "Failure" ? `: ${waited.failure.message}` : ""}`,
          undefined,
          report.error,
        );
      yield* store.finishStage(roundId, plan.stage, "done", null).pipe(
        Effect.catch((failure) =>
          Effect.logError("a finished planner stage could not be recorded", {
            roundId,
            stage: plan.stage,
            detail: failure.message,
            cause: failure,
          }),
        ),
      );
      return { _tag: "done" } as const;
    });

    return Effect.scoped(body).pipe(
      // A defect, or a read that failed, is the stage's failure and never the round's: it is
      // skipped with the cause. Interruptions pass through untouched, so Stop round still
      // stops the round.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.andThen(
              Effect.logError("a planner stage failed", {
                roundId,
                stage: plan.stage,
                cause,
              }),
              skip(`it failed: ${Cause.pretty(cause).split("\n")[0] ?? ""}`),
            ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          current.harnessSessionId = null;
          const held = supervised.get(roundId);
          if (held !== undefined)
            supervised.set(roundId, {
              ...held,
              harnessSessionId: null,
              stage: null,
            });
        }),
      ),
    );
  };

  /**
   * Settles the round once its chain has run, been stopped or crashed: the row, the fence,
   * every grant of the round and its stages, and — when the planner finished the goal — its
   * pending critical actions; its wind-down is signalled (slice 6d).
   */
  const settle = Effect.fnUntraced(function* (
    store: ObservationStore["Service"],
    ctx: RoundContext,
    status: RoundTerminalStatus,
    end: SupervisionEnd,
    stoppedByOperator: boolean,
  ) {
    const { input, roundId } = ctx;
    const settlement = yield* Effect.result(
      store.settleRound(roundId, status, {
        _tag: "supervisor",
        stoppedByOperator,
      }),
    );
    const fence =
      settlement._tag === "Success" && settlement.success.changed
        ? yield* Effect.result(store.supersedeRound(roundId))
        : undefined;
    const grants =
      ctx.revoked.count +
      (yield* credentials.revokeRound(roundId)) +
      (yield* credentials.revokeStage(roundId)) +
      (yield* credentials.revokeEvaluators(roundId));
    const roundScope = callerScopeOf({
      _tag: "round",
      targetId: input.targetId,
      roundId,
    });
    const mainCalls = yield* calls.countFor(roundScope);
    let toolCallsSeen = mainCalls;
    /** Of whoever planned: the main agent, and its fallback. */
    let plannerCalls = mainCalls;
    for (const plan of ctx.stages) {
      if (plan.kind === "main") continue;
      if (plan.kind === "evaluator") {
        toolCallsSeen += yield* calls.countFor(
          callerScopeOf({
            _tag: "evaluator",
            targetId: input.targetId,
            roundId,
            judges: plan.stage - 1,
          }),
        );
        continue;
      }
      if (plan.kind === "fallback") {
        const itsCalls = yield* calls.countFor(
          callerScopeOf({
            _tag: "round",
            targetId: input.targetId,
            roundId,
            fallback: true,
          }),
        );
        plannerCalls += itsCalls;
        toolCallsSeen += itsCalls;
        continue;
      }
      toolCallsSeen += yield* calls.countFor(
        plan.kind === "butler"
          ? callerScopeOf({
              _tag: "butler",
              targetId: input.targetId,
              roundId,
            })
          : callerScopeOf({
              _tag: "challenger",
              targetId: input.targetId,
              roundId,
              stage: plan.stage,
            }),
      );
    }
    const row = yield* Effect.result(store.loadRound(roundId));
    if (row._tag === "Failure") {
      yield* Effect.logWarning(
        "a planner round's own row could not be read back at settlement; the round is settled either way, but this process cannot say whether it concluded anything",
        { roundId, status, detail: row.failure.message },
      );
    }
    const disposition =
      row._tag === "Success" && row.success !== undefined
        ? row.success.disposition
        : undefined;
    if (plannerCalls === 0 && disposition === null) {
      const unreached = end._tag === "waited";
      yield* Effect.logWarning(
        unreached
          ? "a planner round settled having concluded nothing and having made no authenticated tool call: its tool surface was never reached, so this is not a planner with nothing to say"
          : "a planner round settled having concluded nothing and having made no authenticated tool call, which is expected for how it ended",
        {
          roundId,
          callerScope: roundScope,
          status,
          end: renderEnd(end),
          cause: unreached
            ? "DECISIONS.md §24.2 caveat 1: an MCP registration can be connected and not yet callable. Open another round on this goal."
            : "the round did not run to its own finish, so nothing here says its tools were unreachable",
        },
      );
    }
    if (settlement._tag === "Failure") {
      yield* Effect.logError(
        "a round could not be settled; its row is left for the startup sweep to reconcile",
        {
          roundId,
          wanted: status,
          detail: settlement.failure.message,
          cause: settlement.failure,
        },
      );
    }
    yield* Effect.logInfo("a planner round settled", {
      roundId,
      end: renderEnd(end),
      status,
      changed:
        settlement._tag === "Success" ? settlement.success.changed : "unknown",
      fenceNow:
        fence === undefined
          ? "unchanged"
          : fence._tag === "Success"
            ? (fence.success ?? "no row")
            : "unknown",
      grantsRevoked: grants,
      toolCallsSeen,
    });

    // The planner finished the goal — Not met at this settlement, or Met by the main
    // agent's disposition — so its goal-agent sessions are ended the way the operator's end
    // ends them.
    const goal = yield* Effect.result(store.loadGoal(input.goalId));
    const finished =
      (settlement._tag === "Success" &&
        settlement.success.finishedGoal !== undefined) ||
      (goal._tag === "Success" &&
        goal.success !== undefined &&
        goal.success.endedRoundId === roundId);
    // Its pending critical actions are withdrawn too (slice 6a fix 1): nothing is sent or
    // stopped for a goal that has ended.
    if (finished && Option.isSome(criticalActions))
      yield* criticalActions.value.withdrawForGoal(
        input.targetId,
        input.goalId,
      );
    // Its goal-agent sessions are never ended by the goal finishing (bug-forge B, the
    // operator's decision 2): the operator keeps talking to the goal agent about it. Its
    // workers and planner stages are wound down (slice 6d), driven from this signal.
    if (finished) {
      yield* announce(signals, {
        _tag: "goalChanged",
        targetId: input.targetId,
        goalId: input.goalId,
      });
      yield* Effect.logInfo(
        "the planner finished a goal; its workers wind down and its goal-agent sessions stay open",
        { roundId, goalId: input.goalId },
      );
    }
    // An agent of the round paused the goal, and it takes effect with this settlement (round
    // savepause1): its workers wind down as after the operator's Pause.
    if (
      settlement._tag === "Success" &&
      settlement.success.pausedGoal === true
    ) {
      yield* announce(signals, {
        _tag: "goalChanged",
        targetId: input.targetId,
        goalId: input.goalId,
      });
      yield* Effect.logInfo("a planner round paused its goal", {
        roundId,
        goalId: input.goalId,
      });
    }
    return { status, grants, toolCallsSeen };
  });

  /**
   * A round's two openings — the main agent's and a challenger's — from where its goal's
   * work stands **now**: which opening the trigger chooses and the running count it names
   * are read here, over a "what changed" block read once when the round opened. Called as
   * the round opens and again after its butler ({@link rebrief}), which may have stopped a
   * worker: the count the opening names is then the one "Running now" lists.
   */
  const roundOpenings = (
    store: ObservationStore["Service"],
    input: PlanInput,
    trigger: RoundContext["trigger"],
    whatChanged: WhatChanged,
    butlerUnfinished: boolean,
    /** The round's list of waiting items is up to this time: only in YOLO mode. */
    yoloUpTo: number | undefined,
  ) =>
    Effect.gen(function* () {
      // What the main agent decides for the operator, first of all (round yolo1).
      const toDecide =
        yoloUpTo === undefined
          ? ""
          : waitingItemsSection({
              items: yield* store.waitingItems(input.goalId, yoloUpTo),
              overruled: (yield* store.decisionsOf(input.goalId)).filter(
                // A positive checked after all was checked by the triager, not decided by
                // the operator: the briefing's own lines say what it is now.
                (made) =>
                  made.overruledAt !== null && made.decision !== "unchecked",
              ),
            });
      const work = yield* store.workInFlight(input.goalId);
      const kind = openingKindFor(trigger.startedBy, work);
      // Why open intents wait, read only for the "waiting" opening (goal port D1).
      const waitingWhy =
        kind === "waiting"
          ? waitingWhyOf({
              planAutomatically: (yield* store.goalSettings(input.goalId))
                .settings.planAutomatically,
              targetBusy: (yield* store.claimedIntents()).length,
              targetMax: (yield* store.targetRunLimit(input.targetId))
                .maxConcurrent,
            })
          : undefined;
      const values = {
        startedBy: trigger.startedBy,
        whatChanged,
        runningCount: work.claimed,
        waitingCount: work.waiting,
        waitingWhy,
        completedIntents: trigger.intentIds.map((intentId) => ({
          intentId,
          outcome:
            whatChanged.intentsCompleted.find(
              (intent) => intent.intentId === intentId,
            )?.outcome ?? "an outcome",
        })),
      };
      return {
        // Only the main agent is told that the butler did not finish: it is the stage
        // that resolves the round's notes and records the disposition.
        main: `${toDecide === "" ? "" : `${toDecide}\n\n`}${roundOpeningSection(kind, { ...values, butlerUnfinished })}`,
        challenger: roundOpeningSection(undefined, {
          ...values,
          reader: "challenger",
        }),
      };
    });

  /**
   * Builds the creative stages' briefing again, once the round's butler has ended (surface
   * tree ST3b-1): what it stopped is no longer running and what it resolved is no longer
   * waiting. Restricted to **the round's own notes** — a note sent while the butler ran is
   * the next round's, and this round's main agent could not resolve it.
   *
   * The opening is rendered again too (fix round 1), from the record as the butler left it:
   * its running count is the one "Running now" lists, and when the butler **did not
   * finish** — its row says so, the same row `record_round_disposition` and
   * `resolve_planner_note` read — the main agent's opening leads with the line that says
   * no note is resolved in this round, and the notes section says they wait (ST3b-2, O1).
   *
   * Never fails the round: a read that fails, or a briefing now over the ceiling, leaves the
   * stages the briefing built before the butler ran, logged. Not under the round's wind
   * lock — it prompts nothing.
   */
  const rebrief = (
    ctx: RoundContext,
    store: ObservationStore["Service"],
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const unfinished = butlerDidNotFinish(
        yield* store.roundStages(ctx.roundId),
      );
      const openings = yield* roundOpenings(
        store,
        ctx.input,
        ctx.trigger,
        ctx.opening.whatChanged,
        unfinished,
        ctx.chain.yolo === true ? ctx.opening.briefedAt.at : undefined,
      );
      const built = yield* buildGoalBriefing(
        ctx.input.goalId,
        ctx.briefingMaxChars,
        {
          opening: openings.main,
          challengerOpening: openings.challenger,
          running: "lines",
          noteIds: new Set(ctx.notes),
          notesWait: unfinished,
          fitChars: TASK_BRIEFING_MAX_CHARS,
        },
      ).pipe(Effect.provideService(ObservationStore, store), (building) =>
        Option.isSome(activity)
          ? Effect.provideService(building, WorkerActivity, activity.value)
          : building,
      );
      ctx.briefing = built.rendered;
      ctx.challengerBriefing = built.challengerRendered ?? built.rendered;
      ctx.withContexts = built.withContexts;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "a round's briefing could not be built again after its butler ran; its stages are handed the one built before",
              { roundId: ctx.roundId, cause },
            ),
      ),
    );

  /**
   * Puts the execution contexts as they stand now into the round's briefings, as a stage
   * starts: a proof dismissed or withdrawn since the round opened no longer stands for the
   * stages after it. A read that fails leaves the briefing as it was, logged.
   */
  const refreshContexts = (
    ctx: RoundContext,
    store: ObservationStore["Service"],
  ): Effect.Effect<void> =>
    briefedContexts(store, ctx.input.targetId, ctx.input.goalId).pipe(
      Effect.map((contexts) => {
        const now = ctx.withContexts(contexts);
        if (now === undefined) return;
        ctx.briefing = now.main;
        ctx.challengerBriefing = now.challenger;
      }),
      Effect.catch((cause) =>
        Effect.logWarning(
          "a round's execution contexts could not be read again for its next stage; it is handed the ones read before",
          { roundId: ctx.roundId, cause },
        ),
      ),
    );

  /** Records a stage that had nothing to do in this round. */
  const notNeeded = (
    ctx: RoundContext,
    store: ObservationStore["Service"],
    plan: StagePlan,
  ): Effect.Effect<void> =>
    store
      .finishStage(
        ctx.roundId,
        plan.stage,
        "skipped",
        plan.kind === "fallback"
          ? STAGE_FALLBACK_NOT_NEEDED
          : plan.kind === "evaluator"
            ? STAGE_NOTHING_TO_EVALUATE
            : STAGE_NOT_NEEDED,
      )
      .pipe(
        Effect.catch((failure) =>
          Effect.logError(
            "a round's stage, which had nothing to do, could not be recorded as skipped; the round's end closes it",
            {
              roundId: ctx.roundId,
              stage: plan.stage,
              detail: failure.message,
              cause: failure,
            },
          ),
        ),
      );

  /**
   * Whether the agent that planned the round was refused (round fallback1): what bit saw
   * itself, else what an evaluator says of its run, else — nobody could say — its work
   * stands, marked. The answer is read off the stage it was written on, never from how the
   * evaluator's session ended. `left` is a round winding down before anybody looked: the
   * recorded end stays held and nothing more starts.
   */
  const looked = (
    ctx: RoundContext,
    store: ObservationStore["Service"],
    input: {
      readonly judged: StagePlan;
      readonly evaluator: StagePlan;
      readonly end: PlanningStageEnd;
      readonly run: Effect.Effect<StageResult>;
    },
  ) =>
    Effect.gen(function* () {
      const { roundId } = ctx;
      const { judged, evaluator } = input;
      const stage = Effect.map(store.roundStages(roundId), (stages) =>
        stages.find((each) => each.stage === judged.stage),
      );
      const record = (check: StageCheck) =>
        Effect.flatMap(
          store.recordStageCheck(roundId, judged.stage, check),
          ({ goalEnded }) =>
            goalEnded
              ? announce(signals, {
                  _tag: "goalChanged",
                  targetId: ctx.input.targetId,
                  goalId: ctx.input.goalId,
                })
              : Effect.void,
        );
      if (windAskedOf(ctx) !== undefined) return "left" as const;
      const ended = yield* stage;
      if (ended === undefined) return "left" as const;
      const seen = seenRefusal(input.end, ended);
      if (seen !== undefined) {
        yield* record(seen);
        yield* notNeeded(ctx, store, evaluator);
        return "refused" as const;
      }
      let why = "";
      for (let tries = 0; tries < EVALUATOR_TRIES; tries += 1) {
        if (tries > 0 && !(yield* store.reopenStage(roundId, evaluator.stage)))
          break;
        const result = yield* input.run;
        const check = (yield* stage)?.check ?? null;
        if (check !== null)
          return check.answer === "refused"
            ? ("refused" as const)
            : ("stands" as const);
        if (windAskedOf(ctx) !== undefined) return "left" as const;
        if (result._tag === "skipped") why = result.reason;
      }
      yield* Effect.logWarning(
        "nobody could say whether a round's main agent was refused, so what it recorded stands, marked as not checked",
        { roundId, stage: judged.stage, reason: why },
      );
      yield* record({
        answer: "not_checked",
        by: null,
        words: why,
        quote: null,
      });
      return "stands" as const;
    });

  /**
   * The round's fiber: open the row, run every stage, settle. The gate is answered once the
   * first stage has been prompted or skipped, so a caller sees a round that has begun.
   */
  const supervise = (
    ctx: RoundContext,
    gate: Deferred.Deferred<PlanRoundStarted, PlanRefused>,
  ) => {
    const { input, roundId } = ctx;
    let ending: SupervisionEnd = { _tag: "stopped" };
    /** Whether somebody planned the round to its end, as far as anybody could say. */
    let jobDone = false;
    return Effect.scoped(
      Effect.gen(function* () {
        const store = yield* stores.open(input.targetId);
        const opened = yield* Effect.result(
          store.openRound(
            {
              callerScope: operatorScope(input.targetId),
              targetId: input.targetId,
            },
            {
              goalId: input.goalId,
              roundId,
              budget: ctx.budget,
              harnessInstanceId: null,
              providerId: null,
              modelId: null,
              harnessSessionId: null,
              chain: ctx.chain,
              notes: ctx.notes,
              startedBy: ctx.trigger.startedBy,
              startedFor: ctx.trigger.intentIds,
              briefedAt: ctx.opening.briefedAt,
            },
          ),
        );
        if (opened._tag === "Failure") {
          yield* Deferred.fail(gate, refuse(opened.failure));
          return;
        }
        // The goal loop holds its triggers while a round runs, whoever started it (slice 6c).
        yield* announce(signals, {
          _tag: "roundStarted",
          targetId: input.targetId,
          goalId: input.goalId,
          roundId,
        });
        const authority = opened.success;
        const startedAt = Date.now();
        const liveRound = (given: string[]): LiveRound => ({
          roundId,
          targetId: input.targetId,
          lock: Semaphore.makeUnsafe(1),
          store,
          settled: false,
          taken: [],
          given,
          main: undefined,
        });
        let live = liveRound([]);
        steerable.set(input.goalId, live);
        contexts.set(roundId, ctx);

        let concluded = false;
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            if (concluded) return Effect.void;
            concluded = true;
            return Effect.gen(function* () {
              // Steers still queued never reached the main agent: each is marked not
              // delivered with why, and its event tells the goal's conversation. They stay
              // with this round; nothing moves them to a later one.
              const stoppedByOperator = stopping.has(roundId);
              const reason = stoppedByOperator
                ? "round_stopped"
                : ending._tag === "stopped"
                  ? "server_stopped"
                  : ending._tag === "crashed"
                    ? "round_failed"
                    : "main_stage_skipped";
              yield* Semaphore.withPermit(live.lock)(
                Effect.gen(function* () {
                  live.settled = true;
                  live.main = undefined;
                  if (steerable.get(input.goalId) === live)
                    steerable.delete(input.goalId);
                  const given = yield* Effect.result(
                    store.markSteersNotDelivered({ roundId, reason }),
                  );
                  if (given._tag === "Failure")
                    yield* Effect.logError(
                      "steers left queued at a round's end could not be marked not delivered; the startup sweep will",
                      {
                        roundId,
                        reason,
                        detail: given.failure.message,
                        cause: given.failure,
                      },
                    );
                  else if (given.success.length > 0)
                    yield* Effect.logWarning(
                      "steers queued for a round's main agent were not delivered: the round ended before its main agent took them",
                      { roundId, reason, notDelivered: given.success.length },
                    );
                }),
              );
              stopping.delete(roundId);
              forced.delete(roundId);
              contexts.delete(roundId);
              supervised.delete(roundId);
              yield* releaseGoal(input.goalId, roundId);
              // A round its goal's wind-down cut before its main agent finished is stopped,
              // not uncertain (slice 6d): its stages say which ran and which never started.
              const status: RoundTerminalStatus =
                ending._tag === "stopped"
                  ? "interrupted"
                  : ending._tag === "waited" && jobDone
                    ? "settled"
                    : ending._tag === "waited" && ctx.wind.asked !== undefined
                      ? "interrupted"
                      : "uncertain";
              const settled = yield* settle(
                store,
                ctx,
                status,
                ending,
                stoppedByOperator,
              );
              remember(roundId, settled);
              // The heartbeat re-arms from here, and a trigger held while the round ran
              // starts one round now (slice 6c).
              yield* announce(signals, {
                _tag: "roundEnded",
                targetId: input.targetId,
                goalId: input.goalId,
                roundId,
              });
            });
          }),
        );

        const started = (first: FirstStage | undefined): PlanRoundStarted => ({
          roundId,
          targetId: input.targetId,
          goalId: input.goalId,
          // The chain's stages, as the contract says: the butler runs before the chain, and
          // a fallback main agent after it.
          stages: ctx.chain.plannerChain.length,
          budget: ctx.budget,
          startedAtSequence: authority.startedAtSequence,
          briefingChars: ctx.briefing.length,
          harnessSessionId: first?.harnessSessionId ?? null,
          instanceId: first?.instanceId ?? null,
          providerId: first?.providerId ?? null,
          modelId: first?.modelId ?? null,
          promptChars: first?.promptChars ?? null,
          startedAt,
        });
        supervised.set(roundId, {
          roundId,
          targetId: input.targetId,
          goalId: input.goalId,
          harnessSessionId: null,
          stage: null,
          startedAt,
        });
        const answer = (first?: FirstStage) =>
          Effect.asVoid(Deferred.succeed(gate, started(first)));
        const current: { harnessSessionId: string | null } = {
          harnessSessionId: null,
        };

        /** What the stage of an agent that plans the round came to, as bit saw it. */
        const endOf = (
          plan: StagePlan,
          result: StageResult,
        ): PlanningStageEnd => ({
          ...(plan.kind === "main" && ctx.mainHarness._tag === "down"
            ? { down: ctx.mainHarness.why }
            : {}),
          ...(result._tag === "skipped"
            ? { failed: result.error ?? result.reason }
            : {}),
        });

        let main:
          | { readonly plan: StagePlan; readonly result: StageResult }
          | undefined;
        /** Its butler paused the goal: that ended the round, and no stage follows. */
        let butlerPaused = false;
        for (const plan of ctx.stages) {
          if (butlerPaused) {
            yield* store
              .finishStage(
                roundId,
                plan.stage,
                "skipped",
                STAGE_BUTLER_PAUSED_GOAL,
              )
              .pipe(Effect.ignore);
            continue;
          }
          // These run, or do not, by what the main agent came to: below.
          if (plan.kind === "evaluator" || plan.kind === "fallback") continue;
          if (plan.kind === "butler" && ctx.butlerInbox === undefined) {
            // A quiet round: nothing running, no note waiting. The butler's row says so
            // and nothing is opened for it. The caller is answered by the stage after it,
            // as it was before this role existed.
            yield* notNeeded(ctx, store, plan);
            continue;
          }
          const run = runStage(ctx, store, authority, plan, current, answer);
          const result =
            plan.kind === "butler"
              ? yield* runButlerStage(roundId, plan.stage, store, run)
              : yield* run;
          // A stage skipped before it was prompted still answers the caller: the round has
          // begun, and the next stage carries on.
          yield* answer();
          if (plan.kind === "main") main = { plan, result };
          // Whatever the butler came to, the stages after it are briefed from the record
          // as it left it.
          if (plan.kind === "butler") {
            butlerPaused =
              (yield* store.loadRound(roundId))?.disposition === "goal_paused";
            if (!butlerPaused) yield* rebrief(ctx, store);
          }
        }

        const [evaluator, fallback, second] = ctx.stages.filter(
          (plan) => plan.kind === "evaluator" || plan.kind === "fallback",
        );
        if (butlerPaused) jobDone = true;
        else if (
          main === undefined ||
          evaluator === undefined ||
          fallback === undefined ||
          second === undefined
        )
          jobDone = main?.result._tag === "done";
        else {
          const lookAt = (
            judged: StagePlan,
            by: StagePlan,
            result: StageResult,
          ) =>
            looked(ctx, store, {
              judged,
              evaluator: by,
              end: endOf(judged, result),
              run: runStage(ctx, store, authority, by, current, answer),
            });
          const found = yield* lookAt(main.plan, evaluator, main.result);
          jobDone = found === "stands";
          if (found === "stands") {
            yield* notNeeded(ctx, store, fallback);
            yield* notNeeded(ctx, store, second);
          } else if (found === "refused" && ctx.wind.asked === undefined) {
            if (ctx.fallbackUnusable !== undefined) {
              yield* Effect.logWarning(
                "a round's main agent was refused and its fallback cannot stand in",
                { roundId, reason: ctx.fallbackUnusable },
              );
              yield* store.finishStage(
                roundId,
                fallback.stage,
                "skipped",
                ctx.fallbackUnusable,
              );
              yield* notNeeded(ctx, store, second);
            } else {
              // It plans the round as it stands now: the main agent's intents, the notes it
              // resolved. From here a steer reaches the fallback.
              yield* rebrief(ctx, store);
              if (live.settled) {
                live = liveRound(live.given);
                steerable.set(input.goalId, live);
              }
              const result = yield* runStage(
                ctx,
                store,
                authority,
                fallback,
                current,
                answer,
              );
              jobDone = (yield* lookAt(fallback, second, result)) === "stands";
            }
          }
        }
        ending = { _tag: "waited" };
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
        Effect.logError("a planner round supervisor ended abnormally", {
          roundId,
          cause,
        }),
      ),
      Effect.ensuring(
        Deferred.fail(
          gate,
          new PlanRefused({
            reason: "store_unavailable",
            detail:
              "the round was torn down before its first stage began. Its row, if one was written, has been settled by the round's own finalizer — unless this process was interrupted in the moment between that row being committed and the finalizer being registered, which the startup sweep reconciles.",
          }),
        ),
      ),
      Effect.ensuring(releaseGoal(input.goalId, roundId)),
    );
  };

  /**
   * The instance a chain row's pill runs on: the one it names, or — for "the server's
   * default" — **the first configured instance** (goal port, D4), named explicitly so the
   * resolver refuses it by name when it is not ready. The resolver's own default is the
   * first *ready* instance, and a stage on that would move a target's briefing to another
   * provider whenever the first one failed to start.
   */
  const pillInstanceId = (pill: ChainAgent["pill"]): string | undefined =>
    pill.harness ??
    defaultPillInstance(resolver.instances)?.instance.instanceId;

  /**
   * The settings this round runs under: the goal's, snapshot now. An explicit harness or
   * model in the request overrides the main agent's pill (no caller sends one today).
   */
  const roundSettings = (
    input: PlanInput,
  ): Effect.Effect<RoundChain, PlanRefused> =>
    Effect.scoped(
      Effect.flatMap(stores.open(input.targetId), (store) =>
        Effect.all({
          stored: store.goalSettings(input.goalId),
          yolo: store.yoloOf(input.goalId),
        }),
      ),
    ).pipe(
      // YOLO mode as it stands when the round opens (round yolo1): turned on later, it
      // applies from the next round.
      Effect.map(({ stored, yolo }): RoundChain => ({
        ...roundChainOf(stored.settings),
        ...(yolo === undefined ? {} : { yolo: true as const }),
      })),
      Effect.catch((error) =>
        error._tag === "SettingsGoalMissing"
          ? // Left to the briefing read, which refuses `goal_not_found` for it.
            Effect.succeed(roundChainOf(builtInGoalSettings()))
          : error._tag === "SettingsRowError"
            ? Effect.fail(
                new PlanRefused({
                  reason: "store_unavailable",
                  detail: `goal ${input.goalId}'s settings could not be read (${error.detail}), so no round was opened rather than one on a chain nobody chose`,
                }),
              )
            : Effect.fail(refuse(error)),
      ),
      Effect.map((chain): RoundChain => {
        const last = chain.plannerChain.at(-1);
        if (
          last === undefined ||
          (input.instanceId === undefined && input.model === undefined)
        )
          return chain;
        const main: ChainAgent = {
          ...last,
          pill: {
            ...last.pill,
            ...(input.instanceId === undefined
              ? {}
              : { harness: input.instanceId }),
            ...(input.model === undefined ? {} : { model: input.model }),
          },
        };
        return {
          ...chain,
          plannerChain: [...chain.plannerChain.slice(0, -1), main],
        };
      }),
    );

  const start: PlanSupervisor["Service"]["start"] = Effect.fn(
    "PlanSupervisor.start",
  )(function* (input) {
    const roundId = identifier.newRoundId();
    const settings = yield* roundSettings(input);
    // "Intents per round" from the goal's settings, capped by the server's ceiling. Written
    // onto the snapshot too, so a challenger's draft limit is the same number.
    const budget = Math.max(1, Math.min(settings.intentsPerRound, ceiling));
    const mainPill = settings.plannerChain.at(-1)?.pill;
    const chain: RoundChain = {
      ...settings,
      intentsPerRound: budget,
      // The evaluator's own pill, or the default on another family, as the harnesses say now.
      ...(settings.mainEvaluator === undefined || mainPill === undefined
        ? {}
        : {
            mainEvaluator: {
              ...settings.mainEvaluator,
              pill: yield* evaluatorPill(resolver, {
                evaluator: settings.mainEvaluator.pill,
                main: mainPill,
              }),
            },
          }),
    };
    const stages: StagePlan[] = [
      // The butler first, when this round's snapshot names one (every round since surface
      // tree ST3b-1): whether it runs is decided from its inbox, below.
      ...(chain.butler === undefined
        ? []
        : [
            {
              stage: BUTLER_STAGE,
              kind: "butler" as const,
              agent: { ...chain.butler, brief: "" },
            },
          ]),
      ...chain.plannerChain.map((agent, index): StagePlan => ({
        stage: index + 1,
        kind: index === chain.plannerChain.length - 1 ? "main" : "challenger",
        agent,
      })),
    ];
    const main = stages.at(-1);
    stages.push(
      ...fallbackStages(chain).map(({ stage, kind, agent }): StagePlan => ({
        stage,
        kind,
        agent: { ...agent, brief: "" },
      })),
    );
    if (main === undefined) {
      return yield* new PlanRefused({
        reason: "store_unavailable",
        detail: `goal ${input.goalId}'s planner chain does not end in its main agent, so no round was opened`,
      });
    }
    // Its main agent by name from the loaded set (goal port slice F): refused by name when
    // the set has no main agent of that name, rather than a round with nobody to close it.
    const mainAgent = yield* Effect.result(
      Effect.scoped(
        Effect.flatMap(stores.open(input.targetId), (store) =>
          agentNamed(store, input.targetId, main.agent.definitionId, "main"),
        ),
      ),
    );
    if (mainAgent._tag === "Failure") {
      return yield* new PlanRefused({
        reason:
          mainAgent.failure._tag === "AgentUnavailable"
            ? "agent_unavailable"
            : "store_unavailable",
        detail: `no round was opened: ${mainAgent.failure.message}`,
      });
    }

    yield* endpoints.urls;

    /**
     * The main agent's harness, decided before anything is claimed or written: a round whose
     * main agent cannot run would conclude nothing, so it is refused naming the instance and
     * never swapped for the default — unless its fallback is ready, which then plans the
     * round (round fallback1). Challengers are resolved as each runs, and skipped if theirs
     * cannot be had.
     */
    const chosen = yield* Effect.result(
      resolver.resolve(pillInstanceId(main.agent.pill)),
    );
    const fallback = yield* fallbackState(resolver, {
      fallback: chain.fallbackMain,
      main: chosen._tag === "Success" ? main.agent.pill : undefined,
    });
    if (chosen._tag === "Failure" && fallback._tag !== "ready") {
      const refusal = refuse(chosen.failure);
      return yield* fallback._tag === "none"
        ? refusal
        : new PlanRefused({
            reason: refusal.reason,
            detail: `${refusal.detail} Its fallback main agent cannot plan instead: ${fallback.why}`,
          });
    }
    const mainHarness: RoundContext["mainHarness"] =
      chosen._tag === "Success"
        ? { _tag: "ready", harness: chosen.success }
        : { _tag: "down", why: chosen.failure.message };

    /**
     * Why it started and what changed (goal-loop slice 6c). The opening is chosen by the
     * trigger: a heartbeat opens on supervision while work is in flight and on the stall
     * when nothing is; an intent's outcome opens on what changed; Plan next and the goal
     * agent get the "what changed" block alone. Read like the briefs: a failure refuses.
     * Read before the briefing since goal port G2: it is the briefing's first section.
     */
    const trigger = {
      startedBy: input.trigger?.startedBy ?? ("plan_next" as const),
      intentIds: input.trigger?.intentIds ?? [],
    };
    const opening = yield* Effect.result(
      stores.open(input.targetId).pipe(
        Effect.flatMap((store) =>
          Effect.gen(function* () {
            // Where the graph stands before anything this round is shown is read (goal
            // port G2 fix 2): the next round's "what changed" starts here, so whatever is
            // recorded from now on and missed by these reads is shown to the next planner.
            const briefedAt = {
              sequence: yield* store.currentSequence,
              at: yield* Clock.currentTimeMillis,
            };
            const changed = yield* store.whatChangedSince(input.goalId);
            const rounds = yield* store.roundsForGoal(input.goalId);
            const whatChanged = whatChangedOf(changed, rounds);
            return {
              ...(yield* roundOpenings(
                store,
                input,
                trigger,
                whatChanged,
                // No butler has run yet; its outcome is told after it (`rebrief`).
                false,
                chain.yolo === true ? briefedAt.at : undefined,
              )),
              whatChanged,
              briefedAt,
            };
          }),
        ),
        Effect.scoped,
      ),
    );
    if (opening._tag === "Failure") return yield* refuse(opening.failure);

    /** The briefing, before the claim: over the ceiling refuses and starts nothing. */
    const prepared = yield* Effect.result(
      stores.open(input.targetId).pipe(
        Effect.flatMap((store) =>
          buildGoalBriefing(
            input.goalId,
            input.briefingMaxChars ?? DEFAULT_GOAL_BRIEFING_MAX_CHARS,
            {
              opening: opening.success.main,
              challengerOpening: opening.success.challenger,
              // One line a running intent for the creative stages; the control detail is
              // the butler's inbox (surface tree ST3b-1).
              running: "lines",
              // Read whole through read_task (ST3c, item 9).
              fitChars: TASK_BRIEFING_MAX_CHARS,
            },
          ).pipe(Effect.provideService(ObservationStore, store), (built) =>
            Option.isSome(activity)
              ? Effect.provideService(built, WorkerActivity, activity.value)
              : built,
          ),
        ),
        Effect.scoped,
      ),
    );
    if (prepared._tag === "Failure") {
      const failure = prepared.failure;
      if (failure._tag === "GoalBriefingTooLarge") return yield* failure;
      if (failure._tag === "GoalBriefingError") {
        return yield* new PlanRefused({
          reason: "goal_not_found",
          detail: `no goal ${input.goalId} is recorded in target ${input.targetId}, so there is nothing to plan`,
        });
      }
      return yield* refuse(failure);
    }

    /**
     * The two briefs, as this target has them now. A failure refuses the round: sending
     * bit's text in place of an edit the operator made would be a silent substitution.
     * Each stage's opening is read as it starts, so an edit saved mid-round reaches the
     * stages after it (no versions).
     */
    const briefs = yield* Effect.result(
      stores.open(input.targetId).pipe(
        Effect.flatMap((store) =>
          Effect.all({
            first: briefText(store, input.targetId, "planner-round"),
            later: briefText(store, input.targetId, "challenger-stage"),
            // The worker skills the target offers (findings loop F3). Guidance: a read
            // that fails plans without the index rather than refusing the round.
            // bit's own worker skills lead the index (encv D6): every worker holds them.
            workerSkills: store.skillSet(input.targetId).pipe(
              Effect.map((set): readonly WorkerSkillLine[] => [
                ...BIT_WORKER_SKILLS,
                ...set.skills.flatMap((skill): WorkerSkillLine[] =>
                  skill.role === "worker" &&
                  skill.problem === null &&
                  skill.name !== null &&
                  skill.description !== null
                    ? [{ name: skill.name, description: skill.description }]
                    : [],
                ),
              ]),
              Effect.catch((cause) =>
                Effect.as(
                  Effect.logWarning(
                    "a target's worker skills could not be read; the round plans with bit's own only",
                    { targetId: input.targetId, cause },
                  ),
                  BIT_WORKER_SKILLS,
                ),
              ),
            ),
          }),
        ),
        Effect.scoped,
      ),
    );
    if (briefs._tag === "Failure") return yield* refuse(briefs.failure);

    const ctx: RoundContext = {
      input,
      roundId,
      chain,
      budget,
      stages,
      mainHarness,
      fallbackUnusable: fallback._tag === "unusable" ? fallback.why : undefined,
      briefing: prepared.success.rendered,
      // A challenger's opening is the "what changed" block without the main agent's
      // trigger-specific instructions: the same briefing, rendered with that (goal port G2)
      // and measured against the ceiling with the main agent's (G2 fix 1).
      challengerBriefing:
        prepared.success.challengerRendered ?? prepared.success.rendered,
      withContexts: prepared.success.withContexts,
      // The same read decides whether the butler runs and what it is handed: a worker of
      // the goal running now, or a note waiting.
      butlerInbox: butlerHasWork(prepared.success.briefing)
        ? renderButlerInbox(
            prepared.success.briefing,
            opening.success.whatChanged,
          )
        : undefined,
      briefingMaxChars:
        input.briefingMaxChars ?? DEFAULT_GOAL_BRIEFING_MAX_CHARS,
      notes: (prepared.success.briefing.operatorNotes ?? []).map(
        (note) => note.noteId,
      ),
      workerSkills: briefs.success.workerSkills,
      briefs: briefs.success,
      opening: opening.success,
      trigger,
      revoked: { count: 0 },
      wind: { asked: undefined, delivered: false, stage: undefined },
      windLock: Semaphore.makeUnsafe(1),
    };

    const gate = yield* Deferred.make<PlanRoundStarted, PlanRefused>();
    let handedOver = false;

    return yield* Effect.gen(function* () {
      const busy = yield* goalClaim(input.goalId, {
        roundId,
        targetId: input.targetId,
      });
      if (busy !== undefined) return yield* busy;
      const fiber = fork(roundId, supervise(ctx, gate));
      handedOver = true;
      return yield* Effect.raceFirst(
        Deferred.await(gate),
        Effect.andThen(
          Fiber.await(fiber),
          Effect.flatMap(Deferred.isDone(gate), (done) =>
            done
              ? Deferred.await(gate)
              : Effect.andThen(
                  releaseGoal(input.goalId, roundId),
                  Effect.fail(
                    new PlanRefused({
                      reason: "store_unavailable",
                      detail:
                        "this server is shutting down and is no longer opening planner rounds; nothing was prompted",
                    }),
                  ),
                ),
          ),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          handedOver ? Effect.void : releaseGoal(input.goalId, roundId),
        ),
      ),
    );
  });

  /**
   * The butler's stage in a fiber of its own (ST3c, B), so Stop butler can interrupt it and
   * nothing else. Interrupted by Stop butler, it answers as skipped and the chain carries on.
   * Its row reads stopped from the moment the stage starts (fix 1, RV-B1): a stop that lands
   * while its session is opening or registering its tools — before the stage's own
   * finalizer exists — is recorded here, around the whole stage, once its scope has closed
   * (the session, if it opened, ended and its credential revoked). The stage's finalizer,
   * once installed, has already recorded it and asked the harness to interrupt; a row
   * already ended keeps its end. Any other interruption — Stop round, a shutdown, a
   * force-stop — is the round's, and goes on up; a failure was already turned into a skip
   * by the stage itself.
   */
  const runButlerStage = (
    roundId: string,
    stage: number,
    store: ObservationStore["Service"],
    run: Effect.Effect<StageResult, never, never>,
  ): Effect.Effect<StageResult> =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        run.pipe(
          Effect.onInterrupt(() =>
            butlerStopped(roundId)
              ? Effect.ignore(
                  store.finishStage(
                    roundId,
                    stage,
                    "interrupted",
                    STAGE_BUTLER_STOPPED,
                  ),
                )
              : Effect.void,
          ),
        ),
      );
      const entry = { fiber, store, stopped: false };
      butlers.set(roundId, entry);
      const exit = yield* Fiber.await(fiber).pipe(
        // The round's own stop, a shutdown or a force-stop: the stage ends first, as it
        // did when it ran in the round's fiber, so its row is recorded under the round's
        // reason before the round settles.
        Effect.onInterrupt(() => Fiber.interrupt(fiber)),
        Effect.ensuring(
          Effect.sync(() => {
            if (butlers.get(roundId) === entry) butlers.delete(roundId);
          }),
        ),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      if (entry.stopped && Cause.hasInterruptsOnly(exit.cause)) {
        yield* Effect.logInfo(
          "the operator stopped a round's butler; the round carries on to its chain",
          { roundId },
        );
        return { _tag: "skipped", reason: STAGE_BUTLER_STOPPED } as const;
      }
      return yield* Effect.failCause(exit.cause);
    });

  const stopButler: PlanSupervisor["Service"]["stopButler"] = Effect.fn(
    "PlanSupervisor.stopButler",
  )(function* (roundId) {
    const butler = butlers.get(roundId);
    if (butler === undefined)
      return yield* new PlanRefused({
        reason: "butler_not_running",
        detail: `no butler stage of ${roundId} is running in this process: it has ended — finished, skipped or stopped — or the round is not this server's. Nothing was stopped.`,
      });
    butler.stopped = true;
    // Waits for the stage's records: its session asked to stop, its row written.
    yield* Fiber.interrupt(butler.fiber);
    // A butler that ended on its own a moment before keeps its own record, and the stop
    // says so rather than answering as if it had stopped something (fix 1, RV-N2).
    const stages = yield* Effect.result(butler.store.roundStages(roundId));
    const own =
      stages._tag === "Success"
        ? stages.success.find((stage) => stage.kind === "butler")
        : undefined;
    if (
      own !== undefined &&
      own.status !== "waiting" &&
      own.status !== "running" &&
      own.failure !== STAGE_BUTLER_STOPPED
    )
      return yield* new PlanRefused({
        reason: "butler_already_ended",
        detail: "The butler had already ended on its own; nothing was stopped.",
      });
  });

  const stop: PlanSupervisor["Service"]["stop"] = Effect.fn(
    "PlanSupervisor.stop",
  )(function* (roundId) {
    const fiber = yield* FiberMap.get(fibers, roundId);
    if (Option.isNone(fiber)) {
      return yield* new PlanRefused({
        reason: "unknown_round",
        detail: `nothing is running under ${roundId} in this process. If its row still says 'running' it was left by a process that is gone, and the startup sweep is what settles it.`,
      });
    }
    const held = supervised.get(roundId);
    stopping.add(roundId);
    yield* Fiber.interrupt(fiber.value);
    return roundStopReport({
      roundId,
      held,
      settled: settlements.get(roundId),
      stoppedAt: Date.now(),
    });
  });

  const windDown: PlanSupervisor["Service"]["windDown"] = (input) =>
    Effect.gen(function* () {
      const ctx = contexts.get(input.roundId);
      if (ctx === undefined) return undefined;
      return yield* Semaphore.withPermit(ctx.windLock)(
        Effect.gen(function* () {
          if (ctx.wind.asked !== undefined) return ctx.wind.asked.at;
          const at = Date.now();
          ctx.wind.asked = { why: input.why, at, minutes: input.minutes };
          if (ctx.wind.stage !== undefined) yield* deliverWindDown(ctx);
          else
            // Between stages: nothing to tell, and no further stage starts.
            yield* Effect.scoped(
              Effect.flatMap(stores.open(ctx.input.targetId), (store) =>
                store.recordRoundWindDown({
                  roundId: input.roundId,
                  why: input.why,
                  message: "",
                }),
              ),
            ).pipe(Effect.ignore);
          return at;
        }),
      );
    });

  const forceStop: PlanSupervisor["Service"]["forceStop"] = (roundId) =>
    Effect.gen(function* () {
      const fiber = yield* FiberMap.get(fibers, roundId);
      if (Option.isNone(fiber)) return;
      const ctx = contexts.get(roundId);
      if (ctx !== undefined)
        yield* Effect.scoped(
          Effect.flatMap(stores.open(ctx.input.targetId), (store) =>
            store.recordRoundForceStop(roundId),
          ),
        ).pipe(Effect.ignore);
      forced.add(roundId);
      yield* Effect.logInfo(
        "a planner round's wind-down ran out; it is stopped by force",
        { roundId },
      );
      yield* Fiber.interrupt(fiber.value);
    }).pipe(Effect.catchCause(() => Effect.void));

  const steer: PlanSupervisor["Service"]["steer"] = Effect.fn(
    "PlanSupervisor.steer",
  )(function* (input) {
    const live = steerable.get(input.goalId);
    if (live === undefined) return { _tag: "noLiveRound" };
    return yield* Semaphore.withPermit(live.lock)(
      Effect.gen(function* () {
        if (live.settled) return { _tag: "noLiveRound" } as const;
        const main = live.main;
        if (main === undefined) {
          // A challenger runs (or the main agent's message is being built): held for the
          // main agent, never injected into a challenger — and held in the store, under
          // this lock, so the main stage either carries it or finds it as a late steer.
          const queued = yield* Effect.result(
            live.store.queueRoundSteer(
              {
                _tag: "goal",
                callerScope: callerScopeOf({
                  _tag: "goal",
                  targetId: live.targetId,
                  goalId: input.goalId,
                  goalSessionId: input.goalSessionId ?? input.goalId,
                }),
                targetId: live.targetId,
                goalId: input.goalId,
                goalSessionId: input.goalSessionId ?? input.goalId,
              },
              {
                operationId: input.operationId ?? input.messageId,
                roundId: live.roundId,
                urgency: input.urgency,
                messageId: input.messageId,
                directive: input.directive,
              },
            ),
          );
          if (queued._tag === "Failure") {
            yield* Effect.logWarning(
              "a steer could not be queued for a round's main agent; nothing was queued",
              {
                roundId: live.roundId,
                goalId: input.goalId,
                detail: queued.failure.message,
              },
            );
            return yield* refuse(queued.failure);
          }
          yield* Effect.logInfo("a steer was queued for a round's main agent", {
            roundId: live.roundId,
            goalId: input.goalId,
            messageId: input.messageId,
            delivered: !queued.success.replayed,
          });
          return {
            _tag: "queued",
            roundId: live.roundId,
            targetId: live.targetId,
            goalId: input.goalId,
            delivered: !queued.success.replayed,
          } as const;
        }
        const accepted = yield* Effect.result(
          main.harness.prompt(
            main.harnessSessionId,
            steerMessage(input.directive),
            {
              _tag: "steer",
              urgency: input.urgency,
              messageId: input.messageId,
            },
          ),
        );
        if (accepted._tag === "Failure") {
          yield* Effect.logWarning(
            "a harness would not take a steer into a live main agent",
            {
              roundId: live.roundId,
              goalId: input.goalId,
              harnessSessionId: main.harnessSessionId,
              detail: accepted.failure.message,
            },
          );
          return yield* refuse(accepted.failure);
        }
        // A new turn has started on this session, so the terminal event the narration
        // stream carried is a previous turn's: dropped, inside the permit.
        main.report.narrated = undefined;
        live.given.push(input.directive);
        yield* Effect.logInfo("a planner round was steered", {
          roundId: live.roundId,
          goalId: input.goalId,
          harnessSessionId: main.harnessSessionId,
          urgency: input.urgency,
          messageId: input.messageId,
          delivered: accepted.success.delivered,
        });
        return {
          _tag: "steered",
          roundId: live.roundId,
          targetId: live.targetId,
          goalId: input.goalId,
          harnessSessionId: main.harnessSessionId,
          urgency: input.urgency,
          delivered: accepted.success.delivered,
        } as const;
      }),
    );
  });

  return PlanSupervisor.of({
    start,
    stop,
    steer,
    running: Effect.sync(() => [...supervised.values()]),
    windDown,
    forceStop,
    stopButler,
  });
});

/** A round's wind-down as it stands now: a read the type checker does not narrow. */
const windAskedOf = (ctx: {
  readonly wind: { readonly asked: { readonly why: WindDownWhy } | undefined };
}): { readonly why: WindDownWhy } | undefined => ctx.wind.asked;

/** Why a stage never started (slice 6d): its goal's wind-down came first. */
const windDownSkip = (why: WindDownWhy): string =>
  `its goal was ${why === "paused" ? "paused" : why === "ended" ? "ended" : "completed"} before this stage started, so the round winds down without it`;

/**
 * The opening a round's trigger chooses (goal-loop slice 5 of 6c's decisions): a
 * heartbeat opens on supervision while work is in flight — an attempt running, a handoff
 * being written, an open intent waiting to run — and on the stall when nothing is; an
 * intent's outcome opens on what changed. Plan next and the goal agent have none.
 */
export const openingKindFor = (
  startedBy: RoundTrigger,
  work: GoalWorkInFlight,
): RoundOpeningKind | undefined =>
  startedBy === "heartbeat"
    ? work.claimed > 0 || work.running > 0
      ? "supervision"
      : // Nothing runs, but open intents wait to start (goal port D1): Plan automatically
        // is off, or a cap is reached by other work. Still in flight for Not met.
        isInFlight(work)
        ? "waiting"
        : "stalled"
    : startedBy === "intent_completed"
      ? "intents-completed"
      : undefined;

/**
 * Why a goal's open intents wait while none of its work runs (goal port D1), for the
 * "waiting" opening: Plan automatically off, or the target's "Run at most (whole target)"
 * reached by other goals' work, or neither — then the next check with room starts them.
 */
export const waitingWhyOf = (input: {
  readonly planAutomatically: boolean;
  readonly targetBusy: number;
  readonly targetMax: number;
}): string =>
  !input.planAutomatically
    ? "Plan automatically is off for this goal, so they wait for the operator's Run"
    : input.targetBusy >= input.targetMax
      ? `the target's "Run at most (whole target)" (${String(input.targetMax)}) is reached by other goals' work, so they start when a place comes free`
      : "they start at the next dispatch check that has room";

const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  completed_positive: "Positive",
  completed_inconclusive: "Inconclusive",
  completed_negative: "Negative",
};

const isIntentStatus = Schema.is(IntentStatus);

/** How an attempt ended, in the "what changed" block's words. */
const endedWords = (attempt: StoredWhatChanged["attemptsEnded"][number]) =>
  attempt.startRefusal !== null
    ? "could not start"
    : attempt.stoppedBy === "planner"
      ? `${attempt.status} · stopped by the planner (${attempt.stopReason ?? "no reason"})`
      : attempt.stoppedBy === "operator"
        ? `${attempt.status} · stopped by the operator`
        : attempt.refused === true
          ? `${attempt.status} · ${WORKER_REFUSED_MARK}`
          : attempt.status;

/**
 * The pauses the operator ended and the attempts a constraint ended, as a round is told them
 * (round savepause1). An attempt that ended before the last Resume says so: the operator has
 * seen to it since.
 */
const pausesAndStopsOf = (
  changed: StoredWhatChanged,
  oldestFirst: readonly { readonly roundId: string }[],
): Pick<WhatChanged, "pauses" | "constraintStops" | "lastResumedAt"> => {
  const pauses = changed.pauses ?? [];
  const stops = changed.constraintStops ?? [];
  const lastResume = changed.lastResumedAt ?? 0;
  return {
    ...(changed.lastResumedAt === undefined
      ? {}
      : { lastResumedAt: changed.lastResumedAt }),
    ...(pauses.length === 0
      ? {}
      : {
          pauses: pauses.map((pause) => ({
            pausedAt: pause.pausedAt,
            resumedAt: pause.resumedAt ?? pause.pausedAt,
            by:
              pause.planner === null
                ? ("operator" as const)
                : {
                    agent: pause.planner.agent,
                    round:
                      oldestFirst.findIndex(
                        (round) => round.roundId === pause.planner?.roundId,
                      ) + 1,
                    reason: pause.planner.reason,
                    constraint: pause.planner.constraint,
                  },
          })),
        }),
    ...(stops.length === 0
      ? {}
      : {
          constraintStops: stops.map(({ endedAt, ...stop }) => ({
            ...stop,
            beforeResume: endedAt <= lastResume,
          })),
        }),
  };
};

/** The store's "what changed" in the prompt's shape, with the previous round's number. */
export const whatChangedOf = (
  changed: StoredWhatChanged,
  /** The goal's rounds, newest first, as `roundsForGoal` reads them. */
  rounds: readonly { readonly roundId: string }[],
): WhatChanged => {
  const oldestFirst = [...rounds].reverse();
  const since = changed.since;
  const index =
    since === undefined
      ? -1
      : oldestFirst.findIndex((round) => round.roundId === since.roundId);
  return {
    sinceRound: index === -1 ? null : index + 1,
    intentsCompleted: changed.intentsCompleted.map((intent) => {
      /*
       * An intent of another kind is worded as its own section of the briefing words it
       * (F5 review 1, L5), from the one derivation both read (`intentResultOf`): a
       * finding intent "not confirmed · markers absent · 2 workers", never "Negative";
       * a fact check by its statement, "checked: not confirmed"; a verification
       * "reproduced".
       */
      const kind = intent.kind ?? "exploration";
      const result = isIntentStatus(intent.status)
        ? intentResultOf({
            kind,
            status: intent.status,
            attempts: intent.ends ?? [],
            positives: [],
            triagePending: false,
          })
        : undefined;
      return result === undefined
        ? {
            intentId: intent.intentId,
            // "Inconclusive (rate-limited)" when its worker's end named why (F1).
            outcome: withInconclusiveReason(
              OUTCOME_WORDS[intent.status] ?? intent.status,
              intent.inconclusiveReason,
            ),
            question: intent.question,
          }
        : {
            intentId: intent.intentId,
            kind: INTENT_KIND_LABELS[kind],
            outcome: intentResultPhrase(kind, result),
            question:
              kind === "fact_check"
                ? (intent.statement ?? intent.question)
                : intent.question,
          };
    }),
    attemptsEnded: changed.attemptsEnded.map((attempt) => ({
      attemptId: attempt.attemptId,
      intentId: attempt.intentId,
      ended: endedWords(attempt),
    })),
    observations: changed.observations.map((observation) => ({
      observationId: observation.observationId,
    })),
    ...((changed.constraintsRetired ?? []).length === 0
      ? {}
      : { constraintsRetired: changed.constraintsRetired }),
    ...pausesAndStopsOf(changed, oldestFirst),
  };
};
