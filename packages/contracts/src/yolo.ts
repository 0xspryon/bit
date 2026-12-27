/**
 * YOLO mode (round yolo1): a switch per goal, off by default. While it is on, what would wait
 * for the operator is decided by the agents that plan the goal, and by bit.
 *
 * - {@link GoalYoloView}: that it is on, since when, and how the operator turned it on.
 * - {@link WAITING_DECISIONS}: what may be decided about each kind of waiting item.
 * - {@link WaitingDecisionView}: one thing decided for the operator, for Overview's list, with
 *   what overrules it.
 * - {@link YoloRequestState}: where the goal agent's question whether to turn it on stands.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

const EpochMillis = Schema.Finite;

/** How the operator turned it on: with the goal's switch, or by answering in a chat. */
export const YoloTurnedOnBy = Schema.Literals(["switch", "chat"]);
export type YoloTurnedOnBy = typeof YoloTurnedOnBy.Type;

/** A goal in YOLO mode. */
export const GoalYoloView = Schema.Struct({
  since: EpochMillis,
  by: YoloTurnedOnBy,
  /**
   * Why its fallback main agent cannot stand in now (its harness is down, say). YOLO stays
   * on: the main agent goes on alone. Absent while it can.
   */
  fallbackProblem: Schema.optionalKey(Schema.String),
});
export type GoalYoloView = typeof GoalYoloView.Type;

/** What can wait and be decided for the operator: Needs you's kinds, and a constraint. */
export const DecidedKind = Schema.Literals([
  "approval",
  "side_quest",
  "planner_question",
  "paused_for_you",
  "outcome_unknown",
  "constraint",
  "triage_pending",
  "report_waiting",
]);
export type DecidedKind = typeof DecidedKind.Type;

/** What the main agent decides with `decide_waiting`: the rest is the butler's and bit's. */
export const PLANNER_DECIDES = [
  "approval",
  "side_quest",
  "planner_question",
  "paused_for_you",
  "outcome_unknown",
] as const satisfies readonly DecidedKind[];
export type PlannerDecides = (typeof PLANNER_DECIDES)[number];

export const PlannerDecision = Schema.Literals([
  "run",
  "decline",
  "answer",
  "resume",
  "withdraw",
]);
export type PlannerDecision = typeof PlannerDecision.Type;

export const WaitingDecision = Schema.Literals([
  ...PlannerDecision.literals,
  "approve",
  "reject",
  "unchecked",
]);
export type WaitingDecision = typeof WaitingDecision.Type;

/** The decisions each kind of waiting item takes, in the order a briefing names them. */
export const WAITING_DECISIONS: Readonly<
  Record<PlannerDecides, readonly PlannerDecision[]>
> = {
  approval: ["run", "decline"],
  side_quest: ["run", "decline"],
  planner_question: ["answer", "decline"],
  paused_for_you: ["resume", "withdraw"],
  outcome_unknown: ["resume", "withdraw"],
};

/** Who decided for the operator: an agent of a round, or bit itself. */
export const DecidingAgent = Schema.Literals([
  "main",
  "fallback",
  "butler",
  "bit",
]);
export type DecidingAgent = typeof DecidingAgent.Type;

/** That agent, in words. */
export const DECIDING_AGENT_WORDS: Readonly<Record<DecidingAgent, string>> = {
  main: "main agent",
  fallback: "fallback main agent",
  butler: "butler",
  bit: "bit",
};

/** What the operator can do about a decision now; each is an act that existed before YOLO. */
export const DecisionOverrule = Schema.Literals([
  "withdraw_intent",
  "reopen_intent",
  "change_answer",
  "retire_constraint",
  "approve_constraint",
  "check_it",
]);
export type DecisionOverrule = typeof DecisionOverrule.Type;

/** One thing decided for the operator. */
export const WaitingDecisionView = Schema.Struct({
  decisionId: Schema.String,
  kind: DecidedKind,
  /** The question, the triage, the report, the constraint, or the intent itself. */
  subjectId: Schema.String,
  /** The intent it is about, when it is about one. */
  intentId: Schema.NullOr(Schema.String),
  /** What it was about: the intent's question, the planner question, the rule or the claim. */
  about: Schema.String,
  decision: WaitingDecision,
  /** The answer given to a planner question; null for every other decision. */
  answer: Schema.NullOr(Schema.String),
  reason: Schema.String,
  agent: DecidingAgent,
  /** The round that decided, and its place among the goal's; null for bit's own. */
  roundId: Schema.NullOr(Schema.String),
  roundNumber: Schema.NullOr(Schema.Int),
  decidedAt: EpochMillis,
  /** When the operator overruled it; null while it stands. */
  overruledAt: Schema.NullOr(EpochMillis),
  /** What overrules it now; null when nothing does: the work runs, or the goal ended. */
  overrule: Schema.NullOr(DecisionOverrule),
});
export type WaitingDecisionView = typeof WaitingDecisionView.Type;

/** What was decided for the operator on one goal, newest first. */
export const GoalDecisionsView = Schema.Struct({
  decisions: Schema.Array(WaitingDecisionView),
});
export type GoalDecisionsView = typeof GoalDecisionsView.Type;

/** The goal's switch: on or off. */
export const GoalYoloDraft = Schema.Struct({ on: Schema.Boolean });
export type GoalYoloDraft = typeof GoalYoloDraft.Type;

/** Why YOLO was not turned on, and nothing changed. */
export class YoloRefused extends Schema.TaggedError<YoloRefused>()(
  "YoloRefused",
  {
    reason: Schema.Literals([
      "no_fallback",
      "fallback_unusable",
      "goal_ended",
      "unavailable",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Where the goal agent's `request_yolo_mode` stands. */
export const YoloRequestState = Schema.Literals([
  "pending",
  "turned_on",
  "refused",
  "not_yet",
  "withdrawn",
]);
export type YoloRequestState = typeof YoloRequestState.Type;

/** What a save that would leave a goal in YOLO without its fallback is refused with. */
export const TURN_YOLO_OFF_FIRST =
  "This goal is in YOLO mode, which needs a fallback main agent of another model family. Turn YOLO off first, then change it.";
