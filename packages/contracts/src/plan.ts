/**
 * A planner round, as a browser reads it and as a route refuses it.
 *
 * These three shapes — {@link PlanRefused}, {@link PlanRoundStarted} and
 * {@link RunningRound} — were declared in `plan/planSupervisor.ts` while nothing a browser
 * could reach used them, and that file said so with an expiry attached: "the planner's
 * `POST /goals/:goalId/plan` arrives in slice 7, which is where this becomes a browser's
 * concern and where it should move". This is that move. The server's own module now
 * imports them from here, so there is one definition of each rather than a server type
 * and a wire type that have to be kept in step by hand.
 *
 * **What is still the server's and is deliberately not here.** `PlanInput` is not a wire
 * shape: a round's directory and the engagement folder it must not be
 * inside are facts about this installation's filesystem layout, and a browser that could
 * name any of them would be choosing where an agent runs. The route takes a target and a
 * goal from the path and nothing else at all — there is no payload — and the server
 * supplies the rest from the registry.
 *
 * `PlanRoundStopped` is still absent, and now for a different reason. The planner view has
 * arrived and brought its stop control with it, and that route answers with the round's
 * own {@link PlanRoundView} — the settled row, re-read — rather than with a shape of its
 * own. The supervisor's `PlanRoundStopped` carries `credentialsRevoked` and
 * `toolCallsSeen`, which are facts about this process's grant bookkeeping and belong in
 * its log; what the browser needs is the row it is about to redraw. So the server shape
 * stays on the server side, and nothing here describes a stop.
 *
 * Browser-safe: Effect Schema only. No server, Bun, Node or persistence imports.
 */
import { Schema } from "effect";

import { GoalPauser } from "./goal";
import { RoundNoteView } from "./plannerChannels";

import { LiveItem } from "./live";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/**
 * Where a planner round is in its life.
 *
 * The attempt vocabulary minus `succeeded` and `failed`, because a round does not pass or
 * fail: it either produced a disposition or it did not, and the disposition is its own
 * field. This says whether *execution* finished and how, and never what the planning
 * concluded.
 *
 * - `running` — live. The only status under which the round's credential writes.
 * - `settled` — it finished normally, whether or not it recorded a disposition.
 * - `uncertain` — nobody could tell us how it ended.
 * - `interrupted` — it was stopped, by the operator or by a shutdown.
 */
export const RoundStatus = Schema.Literals([
  "running",
  "settled",
  "uncertain",
  "interrupted",
]);
export type RoundStatus = typeof RoundStatus.Type;

/**
 * What a round concluded: the main agent's five answers, and the pause.
 *
 * - `actionable` — it added intents worth running.
 * - `waiting` — nothing to add until work already out comes back.
 * - `no_useful_next_action` — a considered "there is nothing worth doing here". A
 *   judgement, and deliberately not the same fact as having recorded nothing at all,
 *   which is `disposition: null`.
 * - `objective_met` — the goal's objective is established. It **ends the goal** Met, with
 *   `endedBy: "planner"`, and states its basis (round goaldef): the accepted findings it
 *   rests on, or "no finding" with the reason on a knowledge goal.
 * - `ruled_out` — the objective's answer is a confident no (round goaldef). It **ends the
 *   goal** `completed_not_met`, shown "Not met · ruled out", on the goal's own negative
 *   observations it cites.
 * - `goal_paused` — it **pauses the goal** once the round is over (round savepause1), with
 *   the reason as its rationale. Recorded with `pause_goal`, by the main agent, its fallback
 *   or the butler, in place of one of the five; `record_round_disposition` does not take it.
 */
const PLANNED_DISPOSITIONS = [
  "actionable",
  "waiting",
  "no_useful_next_action",
  "objective_met",
  "ruled_out",
] as const;
/** The five `record_round_disposition` takes. */
export const PlannedDisposition = Schema.Literals(PLANNED_DISPOSITIONS);
export type PlannedDisposition = typeof PlannedDisposition.Type;
export const RoundDisposition = Schema.Literals([
  ...PLANNED_DISPOSITIONS,
  "goal_paused",
]);
export type RoundDisposition = typeof RoundDisposition.Type;

/**
 * What started a round (goal-loop slice 6c): every round says why it began.
 *
 * - `plan_next` — the operator's Plan next.
 * - `goal_agent` — the goal agent's `wake_planner`, or a `steer_planner` that found no live
 *   round.
 * - `heartbeat` — "Plan automatically": ten minutes passed since the goal's last round ended.
 * - `intent_completed` — "Plan automatically": an intent of the goal reached an outcome
 *   (Completed · Positive, Inconclusive or Negative); the round names which.
 */
export const RoundTrigger = Schema.Literals([
  "plan_next",
  "goal_agent",
  "heartbeat",
  "intent_completed",
]);
export type RoundTrigger = typeof RoundTrigger.Type;

/** A trigger as the round list says it: "Plan next", "Every 10 minutes". */
export const roundTriggerWords = (trigger: RoundTrigger): string => {
  switch (trigger) {
    case "plan_next":
      return "Plan next";
    case "goal_agent":
      return "The goal agent";
    case "heartbeat":
      return "Heartbeat";
    case "intent_completed":
      return "Intent completed";
  }
};

/**
 * A round this server will not open.
 *
 * Every reason is a decision an operator can act on, and the ones that look alike are
 * kept apart on purpose:
 *
 * - `no_harness` — this server drives no agent at all. Nothing was asked.
 * - `harness_not_ready` — the instance named is not configured here, or did not come up.
 *   Nothing was asked either, which is why it is not `harness_unreachable`.
 * - `harness_unreachable` — a harness was there and did not answer while the round was
 *   being set up. Nothing was prompted.
 * - `goal_busy` — a round is already running on this goal **in this process**, named in
 *   the detail.
 * - `round_conflict` — the *store* refused: a round is already running on this goal
 *   according to the rows, or the round id already exists. Kept apart from `goal_busy`
 *   because one can be true without the other — a row left by a dead process is
 *   `round_conflict` with nothing running.
 * - `goal_not_found`, `goal_not_active` — the goal is not this target's, or it has ended.
 * - `planning_directory_unusable` — the round's own directory could not be made, or sits
 *   inside the workspace where workers run.
 * - `target_unavailable`, `store_unavailable` — the target's database.
 * - `unknown_round` — nothing is running under that id *in this process*.
 *
 * **A briefing over the ceiling is not in this list.** It comes back as the
 * `GoalBriefingRefused` the briefing panel already renders, with the two numbers on it,
 * because "this goal's brief is too large" is one fact and a second spelling of it would
 * be a second thing for a client to learn.
 *
 * `409` because every reason is a conflict with the current state of the goal, the
 * process or the installation rather than a malformed request: the route has no payload
 * to get wrong.
 */
export class PlanRefused extends Schema.TaggedError<PlanRefused>()(
  "PlanRefused",
  {
    reason: Schema.Literals([
      "no_harness",
      "harness_not_ready",
      "harness_unreachable",
      "goal_busy",
      "round_conflict",
      "goal_not_found",
      "goal_not_active",
      "planning_directory_unusable",
      "target_unavailable",
      "store_unavailable",
      "unknown_round",
      // A chain's main agent is not in the target's loaded agent set (goal port slice F).
      "agent_unavailable",
      // Stop butler on a round whose butler stage is not running here (ST3c, B).
      "butler_not_running",
      // Stop butler that lost the race to the butler's own end: nothing was stopped (fix 1).
      "butler_already_ended",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/**
 * What `POST …/goals/:goalId/plan` may carry (ST3c, item 12): an instruction for the round's
 * main agent, said in its opening the way a goal agent's `steer_planner` opens a round when
 * none is live. Nothing else — a round's directory, harness and model stay the server's.
 * A blank directive is none, and so is no body at all: a bare POST still opens a round.
 */
export const PlanDraft = Schema.Struct({
  directive: Schema.optional(Schema.String),
});
export type PlanDraft = typeof PlanDraft.Type;

/** What a started round answers with. */
export const PlanRoundStarted = Schema.Struct({
  roundId: Schema.String,
  targetId: Schema.String,
  goalId: Schema.String,
  /**
   * How many stages the round's chain runs, the main agent included (goal-loop slice 4a).
   * The chain is fixed when the round begins: a settings change applies from the next one.
   */
  stages: Schema.Int,
  /** The most intents the main agent may promote, written on the row; `create_exploration_intent` enforces it. */
  budget: Schema.Int,
  /** Provenance only; never a snapshot guarantee. */
  startedAtSequence: Schema.Number,
  /**
   * The rendered goal briefing's length, in characters — the number the ceiling bounds.
   * Every stage gets this briefing; later stages also get the earlier stages' drafts.
   */
  briefingChars: Schema.Int,
  /**
   * The first stage's session, harness and model, and the length of the message it was
   * sent: what the round began in. All `null` when the first stage was skipped before it
   * was prompted — the chain carried on, and the Planner tab says why.
   */
  harnessSessionId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  providerId: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  promptChars: Schema.NullOr(Schema.Int),
  startedAt: EpochMillis,
});
export type PlanRoundStarted = typeof PlanRoundStarted.Type;

/**
 * One round this process is driving right now.
 *
 * **In this process**, which is the whole reason it is a separate shape from
 * {@link PlanRoundView}. A row that says `running` and a round that is actually being
 * supervised are different claims: a row left behind by a process that died is the first
 * without the second, and it is the startup sweep rather than a stop control that settles
 * it. A client that wants to know whether pressing "Plan next" will be refused
 * `goal_busy` has to ask this; a client that wants to know what a goal's rounds concluded
 * reads the rows.
 */
export const RunningRound = Schema.Struct({
  roundId: Schema.String,
  targetId: Schema.String,
  goalId: Schema.String,
  /** The session of the stage running now, or `null` between stages. */
  harnessSessionId: Schema.NullOr(Schema.String),
  /** The stage running now (1-based), or `null` between stages. */
  stage: Schema.NullOr(Schema.Int),
  startedAt: EpochMillis,
});
export type RunningRound = typeof RunningRound.Type;

/**
 * One planner round as a browser reads it, from the row.
 *
 * `disposition` is null until the round records one, and null is a fact of its own: it
 * means the round concluded nothing, which is different from every one of the four
 * answers — including `no_useful_next_action`, which is a planner's considered judgement
 * rather than an absence.
 *
 * `intentsAdded` is how many intents this round committed, counted from the round's own
 * command receipts. It is what the budget is spent against, so a reader can see a round
 * that stopped because it ran out rather than because it had nothing more to say.
 */
/**
 * One stage of a round's planner chain (goal-loop slice 4a).
 *
 * - `waiting` — an earlier stage is still running.
 * - `running` — its session is working now.
 * - `done` — it ran to its end.
 * - `skipped` — it failed (an error, an endpoint that would not start, a model that refused)
 *   and the chain carried on without it. `failure` says why.
 * - `interrupted` — Stop round cut it.
 * - `not_run` — the round ended before its turn (stopped, or the process went away).
 */
export const StageStatus = Schema.Literals([
  "waiting",
  "running",
  "done",
  "skipped",
  "interrupted",
  "not_run",
]);
export type StageStatus = typeof StageStatus.Type;

/**
 * `butler` is the round's housekeeping stage (surface tree ST3b-1): stage `0`, before the
 * challengers. A round opened before it existed has no such stage. `fallback` is the
 * fallback main agent (round fallback1), in a round whose goal names one: it takes the job
 * over where the main agent was refused. `evaluator` reads the run of the agent before it,
 * the main agent or its fallback, and says whether its model refused.
 */
export const StageKind = Schema.Literals([
  "butler",
  "challenger",
  "main",
  "evaluator",
  "fallback",
]);
export type StageKind = typeof StageKind.Type;

/** The agent role a stage runs as: a fallback main agent is a main agent. */
export const stageRole = (
  kind: StageKind,
): "butler" | "challenger" | "main" | "main_evaluator" =>
  kind === "fallback" ? "main" : kind === "evaluator" ? "main_evaluator" : kind;

/** A stage as a line names it: "main agent", "challenger 2", "fallback main agent". */
export const stageWords = (stage: {
  readonly stage: number;
  readonly kind: StageKind;
}): string => {
  switch (stage.kind) {
    case "butler":
      return "butler";
    case "main":
      return "main agent";
    case "fallback":
      return "fallback main agent";
    case "evaluator":
      return "main agent evaluator";
    case "challenger":
      return `challenger ${String(stage.stage)}`;
  }
};

/** What a stage asked to run on: its chain row's pill, as stored when the round began. */
export const StagePill = Schema.Struct({
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
});
export type StagePill = typeof StagePill.Type;

/** Which harness and model a stage actually ran on, and the thinking level it was sent. */
export const StageRan = Schema.Struct({
  instanceId: Schema.String,
  providerId: Schema.String,
  modelId: Schema.String,
  thinking: Schema.NullOr(Schema.String),
});
export type StageRan = typeof StageRan.Type;

/**
 * Why a stage was `interrupted`, as its `failure` says it: the operator's Stop round, or this
 * server stopping under it. Shared so the Planner tab can tell a shutdown from a Stop (goal
 * port P4, P3 review nit) without a column of its own.
 */
export const STAGE_STOPPED_BY_OPERATOR = "Stop round";
/**
 * A butler stage the operator ended with **Stop butler** (ST3c, B): `interrupted` with this
 * `failure`, so it reads "stopped" and counts as not finished (`butlerDidNotFinish`), and the
 * round carries on to its chain. Stop round is unchanged.
 */
export const STAGE_BUTLER_STOPPED = "Stop butler";
export const STAGE_STOPPED_BY_SERVER =
  "the server stopped while this stage ran";
/**
 * A stage still running when its goal's wind-down ran out (slice 6d): stopped by force. A
 * stage asked to wind down that answered in time ends as it would have.
 */
export const STAGE_FORCE_STOPPED =
  "force-stopped: its goal's wind-down ran out before it finished";

/**
 * Why a butler stage is `skipped` when nothing failed (surface tree ST3b-1): its inbox was
 * empty when the round opened, so no session was started. Its `failure`, by the pattern of
 * {@link STAGE_STOPPED_BY_OPERATOR}: the stage list says "skipped · nothing to do", and a
 * round's "N skipped" count leaves it out.
 */
export const STAGE_NOT_NEEDED =
  "nothing to do: no worker of this goal was running and no operator note was waiting";
/** The same for the stages after a round's main agent (round fallback1). */
export const STAGE_FALLBACK_NOT_NEEDED =
  "nothing to do: the main agent was not refused";
export const STAGE_NOTHING_TO_EVALUATE =
  "nothing to do: there was no finished run to read";
/** The same for every stage after a butler that paused the goal (round savepause1). */
export const STAGE_BUTLER_PAUSED_GOAL =
  "nothing to do: the butler paused the goal";

/** Whether a stage was skipped because it had nothing to do, not because it failed. */
export const stageNotNeeded = (stage: {
  readonly status: StageStatus;
  readonly failure: string | null;
}): boolean =>
  stage.status === "skipped" &&
  (stage.failure === STAGE_NOT_NEEDED ||
    stage.failure === STAGE_FALLBACK_NOT_NEEDED ||
    stage.failure === STAGE_NOTHING_TO_EVALUATE ||
    stage.failure === STAGE_BUTLER_PAUSED_GOAL);

/**
 * Whether a round's butler ended without finishing (surface tree ST3b-1, fix round 1): its
 * stage is over and is neither `done` nor not needed — it failed, was refused or was cut.
 *
 * One predicate for the two places that must agree: the main agent's message says so, and
 * `record_round_disposition` then goes through with the round's notes unresolved, so a
 * housekeeping note nobody could carry out waits for the next round's butler. A round with
 * no butler stage, a butler still `waiting` or `running`, one that ended `done` and one
 * that had nothing to do are all `false`: the round's notes must be resolved as before.
 */
export const butlerDidNotFinish = (
  stages: readonly {
    readonly kind: StageKind;
    readonly status: StageStatus;
    readonly failure: string | null;
  }[],
): boolean => {
  const butler = stages.find((stage) => stage.kind === "butler");
  return (
    butler !== undefined &&
    butler.status !== "waiting" &&
    butler.status !== "running" &&
    butler.status !== "done" &&
    !stageNotNeeded(butler)
  );
};

/**
 * Whether an `interrupted` round was cut by this server stopping rather than by Stop round:
 * a stage says so. A round stopped between stages has no stage to say it, and reads as
 * stopped.
 */
export const roundStoppedByServer = (round: {
  readonly status: RoundStatus;
  readonly stages: readonly { readonly failure: string | null }[];
}): boolean =>
  round.status === "interrupted" &&
  round.stages.some((stage) => stage.failure === STAGE_STOPPED_BY_SERVER);

/**
 * One answer of an agent that a safety filter stopped (round fallback1): when bit saw it,
 * and why in the provider's words. A session can go on after one, so a stage that ended
 * `done` may hold some.
 */
export const SafetyStop = Schema.Struct({
  at: EpochMillis,
  words: Schema.String,
});
export type SafetyStop = typeof SafetyStop.Type;

/**
 * Who refused an agent that plans a round, or what kept it from its work (round fallback1).
 * bit sees all but `model` itself, from the session's end; `model` is the evaluator's word.
 *
 * - `filter`: the provider's safety filter stopped an answer;
 * - `model`: the model would not do part of what it was asked;
 * - `failed`, `quota`, `harness_down`: its session failed, its quota was spent, or its
 *   harness was not ready;
 * - `no_end`: its session ended and it recorded no end for the round.
 */
export const RefusalBy = Schema.Literals([
  "filter",
  "model",
  "failed",
  "quota",
  "harness_down",
  "no_end",
]);
export type RefusalBy = typeof RefusalBy.Type;

/** What was found of an agent that planned a round, once its stage had ended. */
export const StageCheck = Schema.Struct({
  /** `not_checked`: the evaluator failed twice, so what the agent recorded stands. */
  answer: Schema.Literals(["not_refused", "refused", "not_checked"]),
  /** With `refused` only. */
  by: Schema.NullOr(RefusalBy),
  /**
   * What was refused, in the provider's words or the evaluator's; for `not_checked`, why.
   * Empty for `not_refused`.
   */
  words: Schema.String,
  /** The agent's own words the evaluator quoted, when it refused in words. */
  quote: Schema.NullOr(Schema.String),
});
export type StageCheck = typeof StageCheck.Type;

/** An end an agent recorded for its round, before or without it taking effect. */
export const RecordedEnd = Schema.Struct({
  disposition: RoundDisposition,
  rationale: Schema.String,
  /** The constraint a pause named. Absent for every other end, and when it named none. */
  constraintId: Schema.optionalKey(Schema.String),
});
export type RecordedEnd = typeof RecordedEnd.Type;

/** The agent a round was stopped at: a safety filter did it, or its model refused. */
export const RoundStop = Schema.Struct({
  stage: Schema.Int,
  kind: StageKind,
  by: Schema.Literals(["filter", "model"]),
  /** In the provider's words, or what the evaluator says was refused. */
  words: Schema.String,
  quote: Schema.NullOr(Schema.String),
});
export type RoundStop = typeof RoundStop.Type;

/**
 * A round a safety filter ended, on every page. Never "stopped" alone, which is what an
 * operator's Stop round reads.
 */
export const STOPPED_BY_SAFETY_FILTER = "Stopped by a safety filter";
/** The same round where the model itself would not do the work. */
export const REFUSED_BY_THE_MODEL = "Refused by the model";

/** The words a stopped round is shown under. */
export const roundStopHeadline = (stop: Pick<RoundStop, "by">): string =>
  stop.by === "filter" ? STOPPED_BY_SAFETY_FILTER : REFUSED_BY_THE_MODEL;

/** Who refused, as a line says it: "a safety filter stopped it", "its model refused". */
export const refusalWords = (by: RefusalBy): string => {
  switch (by) {
    case "filter":
      return "a safety filter stopped it";
    case "model":
      return "its model refused";
    case "failed":
      return "its session failed";
    case "quota":
      return "its quota or rate limit was spent";
    case "harness_down":
      return "its harness was not ready";
    case "no_end":
      return "it recorded no end for the round";
  }
};
export const RoundStageView = Schema.Struct({
  /**
   * In chain order: the butler is `0` (surface tree ST3b-1), the challengers from `1`, then
   * the main agent, and after it, when the goal names a fallback, an evaluator, the
   * fallback and a second evaluator (round fallback1).
   */
  stage: Schema.Int,
  kind: StageKind,
  definitionId: Schema.String,
  /** The chain row's one-line brief; empty for the main agent. */
  brief: Schema.String,
  requested: StagePill,
  ran: Schema.NullOr(StageRan),
  status: StageStatus,
  failure: Schema.NullOr(Schema.String),
  harnessSessionId: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(EpochMillis),
  endedAt: Schema.NullOr(EpochMillis),
  /** Drafts it saved, and suggestions it appended to earlier drafts. */
  drafts: Schema.Int,
  suggestions: Schema.Int,
  /** What it was given beyond the briefing: earlier stages' drafts and suggestions. */
  given: Schema.Struct({ drafts: Schema.Int, suggestions: Schema.Int }),
  /** The length of the message it was sent, once it was sent. */
  messageChars: Schema.NullOr(Schema.Int),
  /** The answers of this stage a safety filter stopped, oldest first. */
  safetyStops: Schema.Array(SafetyStop),
  /** What was found of this agent's run; null for one nobody looked at (round fallback1). */
  check: Schema.NullOr(StageCheck),
  /**
   * The end this agent recorded, in a round where an end is held until it was looked at. It
   * became the round's own disposition, or stays readable here. Null otherwise.
   */
  recordedEnd: Schema.NullOr(RecordedEnd),
});
export type RoundStageView = typeof RoundStageView.Type;

/**
 * What became of a steer queued for a round's main agent (goal-loop slice 4a, fix 2).
 *
 * - `queued` — the round's challengers are running; it waits for the main agent.
 * - `delivered` — the main agent's opening carrying it was accepted, or it was sent to the
 *   main agent as a steer once it was prompted.
 * - `not_delivered` — the round ended before that, and {@link SteerNotDeliveredReason}
 *   says how. It is never moved to a later round on its own.
 */
export const RoundSteerState = Schema.Literals([
  "queued",
  "delivered",
  "not_delivered",
]);
export type RoundSteerState = typeof RoundSteerState.Type;

/**
 * Why a queued steer never reached the main agent.
 *
 * - `round_stopped` — Stop round ended the round first.
 * - `main_stage_skipped` — the main agent's stage was skipped (its session would not open,
 *   the harness refused its message), so nothing carried the steer.
 * - `round_failed` — the round's supervisor failed.
 * - `server_stopped` — the server stopped or was killed with the steer still queued; the
 *   startup sweep records it.
 * - `harness_refused` — the main agent was prompted, but its harness would not take the
 *   steer that arrived while its message was being built.
 */
export const SteerNotDeliveredReason = Schema.Literals([
  "round_stopped",
  "main_stage_skipped",
  "round_failed",
  "server_stopped",
  "harness_refused",
]);
export type SteerNotDeliveredReason = typeof SteerNotDeliveredReason.Type;

/** One steer queued for a round's main agent, with what became of it. */
export const RoundSteerView = Schema.Struct({
  messageId: Schema.String,
  /** The directive as the goal agent wrote it. */
  directive: Schema.String,
  urgency: Schema.Literals(["queued", "preemptive"]),
  state: RoundSteerState,
  /** Set when, and only when, `state` is `not_delivered`. */
  reason: Schema.NullOr(SteerNotDeliveredReason),
  queuedAt: EpochMillis,
  /** When it was delivered or given up on; null while queued. */
  settledAt: Schema.NullOr(EpochMillis),
});
export type RoundSteerView = typeof RoundSteerView.Type;

/** A not-delivered reason in the words an operator reads. */
export const steerNotDeliveredWords = (
  reason: SteerNotDeliveredReason,
): string => {
  switch (reason) {
    case "round_stopped":
      return "the round was stopped before its main agent ran";
    case "main_stage_skipped":
      return "the round's main agent stage was skipped, so nothing carried it";
    case "round_failed":
      return "the round failed before its main agent ran";
    case "server_stopped":
      return "the server stopped before the round's main agent ran";
    case "harness_refused":
      return "the main agent's harness would not take it";
  }
};

export const PlanRoundView = Schema.Struct({
  roundId: Schema.String,
  goalId: Schema.String,
  targetId: Schema.String,
  status: RoundStatus,
  disposition: Schema.NullOr(RoundDisposition),
  /** Why, in the planner's own words. Null when no disposition was recorded. */
  dispositionRationale: Schema.NullOr(Schema.String),
  /** The constraint its pause named (round savepause1). Absent otherwise. */
  pauseConstraintId: Schema.optionalKey(Schema.String),
  /** That constraint's rule, so the page has its words without the target's list. */
  pauseConstraintRule: Schema.optionalKey(Schema.String),
  /**
   * The agent that recorded the pause, and whether it took effect: not when the operator
   * paused or ended the goal, or stopped the round, first. `bit` for a round after which bit
   * itself paused the goal (round yolo1). Absent for any other end.
   */
  pause: Schema.optionalKey(
    Schema.Struct({ by: GoalPauser, tookEffect: Schema.Boolean }),
  ),
  /** How many intents this round may add in total. */
  budget: Schema.Int,
  /** How many it has added. Never more than {@link budget}. */
  intentsAdded: Schema.Int,
  /** Null for a round that never reached a harness. */
  harnessSessionId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  providerId: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  /** Provenance only; never a snapshot guarantee. */
  startedAtSequence: Schema.Number,
  startedAt: EpochMillis,
  /** When it settled. Null while `running`, and only then. */
  endedAt: Schema.NullOr(EpochMillis),
  /** Its place among the goal's rounds, oldest first, from 1. */
  number: Schema.Int,
  /** The chain it ran, fixed when it began. Empty for a round from before the chain. */
  stages: Schema.Array(RoundStageView),
  /** Drafts the main agent closed by citing attempts. */
  closed: Schema.Int,
  /**
   * Whether the whole chain found nothing new, once it settled: no stage drafted, the main
   * agent recorded no useful next action, and no observation arrived since the previous
   * such round. `null` while it runs, and for a round from before the chain.
   */
  nothingNew: Schema.NullOr(Schema.Boolean),
  /** Rounds in a row, ending with this one, that found nothing new. */
  nothingNewStreak: Schema.Int,
  /**
   * The round found nothing new while work was still in flight (goal-loop slice 6c): an
   * attempt of the goal was running (or writing its handoff summary), or an open intent was
   * waiting to run. Such a round neither counts toward "End as not met after" nor resets
   * the streak: {@link nothingNewStreak} carries the streak it found.
   */
  nothingNewInFlight: Schema.Boolean,
  /**
   * The evaluator failed twice, so what the agent it looked at recorded stands unchecked
   * (round fallback1). Such a round neither counts toward "End as not met after" nor resets
   * the streak.
   */
  notChecked: Schema.Boolean,
  /**
   * Nobody planned the round: the main agent was refused with no fallback to take over, or
   * both were. Such a round is over, `settled`, and neither counts nor resets the streak.
   * Null for every other round.
   */
  stopped: Schema.NullOr(RoundStop),
  /** What started it (slice 6c); `null` for a round from before rounds recorded it. */
  startedBy: Schema.NullOr(RoundTrigger),
  /** The intents whose outcome started it, for `intent_completed`; empty otherwise. */
  startedFor: Schema.Array(Schema.String),
  /** "End as not met after", as the round began; `null` for a round from before the chain. */
  notMetAfter: Schema.NullOr(Schema.Int),
  /**
   * Steers the goal agent queued for this round's main agent, oldest first, with what
   * became of each (fix 2). A steer sent straight into a running main agent is not here:
   * it was delivered as it was sent, and `plan.round.steered` records it.
   */
  steers: Schema.Array(RoundSteerView),
  /**
   * The planner notes this round took when it started, by number (goal-loop slice 4b, H3's
   * "notes: #3"). Fixed for the round. A note it did not resolve is `waiting` here once the
   * round ended: it went on to the next round.
   */
  notes: Schema.Array(RoundNoteView),
});
export type PlanRoundView = typeof PlanRoundView.Type;

/** One suggestion a stage appended to an earlier draft. */
export const DraftSuggestionView = Schema.Struct({
  suggestionId: Schema.String,
  stage: Schema.Int,
  text: Schema.String,
  createdAt: EpochMillis,
});
export type DraftSuggestionView = typeof DraftSuggestionView.Type;

/** One draft a stage saved, with what became of it. */
export const RoundDraftView = Schema.Struct({
  draftId: Schema.String,
  stage: Schema.Int,
  thesis: Schema.String,
  conditions: Schema.String,
  requests: Schema.String,
  whyNew: Schema.String,
  /**
   * Saved as a side-quest (findings loop F8b fix 1): why it is outside the goal's objective
   * and worth testing. Absent for any other draft. Promoted, it is proposed to the operator.
   */
  sideQuestWhy: Schema.optionalKey(Schema.String),
  createdAt: EpochMillis,
  suggestions: Schema.Array(DraftSuggestionView),
  /** The intent the main agent promoted it to, or closed it as; `null` if neither. */
  intentId: Schema.NullOr(Schema.String),
});
export type RoundDraftView = typeof RoundDraftView.Type;

/** One stage's exact message, as stored when it was sent. Read-only. */
export const StageBriefingView = Schema.Struct({
  roundId: Schema.String,
  stage: Schema.Int,
  text: Schema.String,
  chars: Schema.Int,
});
export type StageBriefingView = typeof StageBriefingView.Type;

/**
 * A round this target's rows do not hold.
 *
 * Its own refusal rather than a {@link PlanRefused} with `unknown_round`, because the two
 * are different facts and the planner view does different things about them.
 * `unknown_round` means *this process is not driving it* — which is the ordinary state of
 * every round that has already settled, and of a row a dead process left behind.
 * `RoundNotFound` means the row is not there at all, or belongs to another goal: a request
 * built from the wrong pieces.
 *
 * `404`, for the reason {@link GoalNotFound} is one: the path named something that is not
 * here.
 */
export class RoundNotFound extends Schema.TaggedError<RoundNotFound>()(
  "RoundNotFound",
  {
    targetId: Schema.String,
    goalId: Schema.String,
    roundId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Where a round's narration came from, or why there is none.
 *
 * **Four answers, and three of them are the ones the planner view must never flatten.**
 * Narration is not persisted (the goal and planner flow's decision 14), so after a refresh
 * the only place a round's prose can come from is the harness's own retention — and "we
 * have not heard anything yet", "the harness has thrown it away" and "this round never
 * said anything" are three different facts about one empty list. A screen that rendered
 * them identically would be reporting a forgotten round as a silent one.
 *
 * - `harness` — the harness answered with messages. Ephemeral: it is the harness's copy
 *   and the harness decides how long to keep it.
 * - `pending` — the round is still `running` and the harness has nothing for it yet. A
 *   normal moment at the start of a round, not an absence.
 * - `forgotten` — the harness no longer holds the session, or cannot be asked about it.
 *   **Not an error**: Claude Code deletes its local transcripts after ~30 days and Pi's
 *   session files are deleted by the operator, so for an older round this
 *   is the expected answer.
 * - `none` — the round genuinely produced no narration: it never reached a harness, or it
 *   settled and the harness still knows the session and holds nothing under it.
 */
export const RoundNarrationSource = Schema.Literals([
  "harness",
  "pending",
  "forgotten",
  "none",
]);
export type RoundNarrationSource = typeof RoundNarrationSource.Type;

/**
 * One round's narration as the planner view replays it after a refresh.
 *
 * Paired with the round's own row, never instead of it: the row is where the status and
 * the disposition live, which is the half of a round that *is* durable (decision 16). This
 * is the half that is not.
 */
export const RoundNarration = Schema.Struct({
  roundId: Schema.String,
  /** The harness session this was read from, or null when the round never opened one. */
  harnessSessionId: Schema.NullOr(Schema.String),
  source: RoundNarrationSource,
  /**
   * True only for `harness`: what is shown can disappear.
   *
   * A reader must not present a harness's copy and a durable record as the same kind of
   * thing.
   */
  ephemeral: Schema.Boolean,
  /**
   * A sentence for the operator, set on every source including a successful read.
   *
   * Always non-empty. Three of the four sources have no messages at all, and this is the
   * only thing that distinguishes them on screen.
   */
  note: Schema.String,
  /**
   * What the harness holds of the round, as the **same items the live stream carries**
   * (A6 F10): replies, thinking, tool calls and their results, oldest first, each with
   * `roundId` set — so a reloaded round draws through the one renderer a watched one does.
   * A steer the round was sent is a `turn.other` item labelled `user`.
   *
   * Every `id` is `replay:<n>`, a position in **this answer** and a render key: not the
   * harness's cursor, and not a join with the live tail. That join is the client's own
   * arrival order — it records the in-process narration publish counter before the request
   * leaves and drops live narration at or below it (`apps/web/src/lib/app.svelte.ts`). The
   * residual overlap (an entry the harness held when it answered and this process published
   * before the answer landed) is stated rather than hidden: the block is labelled a replay.
   */
  items: Schema.Array(LiveItem),
  /** Messages this answer stopped short of. A long round is thousands of entries. */
  truncated: Schema.Boolean,
  /**
   * How many harness entries produced no item: nothing in them to show.
   *
   * Since A6 F10 a replay maps every block the live stream would — reply, thinking, tool
   * call, tool result — so what is left is genuinely empty: a block the provider closed
   * with no text, a thinking block from a session whose thinking was not summarized
   * (Claude Code sends it as `""`), a message with no blocks. Counted rather than drawn,
   * because an empty row reads as the agent having said nothing on purpose, and counted
   * rather than hidden, because an omission nobody can count reads as less having happened.
   */
  omittedBlank: Schema.Int,
  /**
   * Whether the round's own prompt was left out of the replay.
   *
   * The round's prompt is the goal's objective plus the whole goal briefing, assembled by
   * this server and sent as the session's only user message — thousands of characters. It is
   * both the largest thing on the screen and the one message that is never the planner
   * speaking, and the same bytes are already on the page verbatim in the briefing panel.
   *
   * **Where it appears in a replay is the harness's choice, not a chronology.** Claude Code
   * returns it first; the first harness bit drove returned it *last*, after an `idle` and an
   * `assistant` entry.
   * So the server omits the first `user` entry **wherever it sits** rather than the first
   * entry — which for a round is our prompt by construction, since the operator cannot
   * prompt a round. Only one is dropped, so a steering directive injected later (slice 9)
   * still appears on either driver.
   */
  promptOmitted: Schema.Boolean,
});
export type RoundNarration = typeof RoundNarration.Type;
