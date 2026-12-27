/**
 * What waits for the operator's decision on one target, across all its goals (round
 * needsyou, design board A21): the Needs you page's list, and the numbers other screens show
 * for it.
 *
 * One item is **one thing to decide**. The list is every goal's own {@link NeedsYouKind}s —
 * the same rows its "Needs you · N" counts, so the page and the goal agree — plus what no
 * goal's number holds: the questions the target's agents ask in their chats, and the
 * constraints that wait. The server derives it in one function (`http/needsYouViews.ts`);
 * how many there are is the list's length, here and in {@link NeedsYouCounts}. Never
 * derived again in a browser.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { ConstraintView } from "./constraints";
import { GoalPauseView, GoalView } from "./goal";
import { CriticalActionView } from "./goalAgent";
import { IntentView } from "./intent";
import { RoundStop } from "./plan";
import { PlannerQuestionView } from "./plannerChannels";

const EpochMillis = Schema.Finite;

const common = {
  /** Its name in the list: the kind and what it is about. Unique, and the same on every read. */
  key: Schema.String,
  /** When it started to wait. */
  since: EpochMillis,
};

/** Something about an intent, in the terms `IntentView.needsYou` uses. */
export const NeedsYouIntentItem = Schema.Struct({
  ...common,
  kind: Schema.Literals([
    "approval",
    "side_quest",
    "triage_pending",
    "report_waiting",
    "outcome_unknown",
    "paused_for_you",
  ]),
  /** The triage, the report, or the intent itself. */
  subjectId: Schema.String,
  goalId: Schema.String,
  /** The intent as the Intents tab reads it: the triage and the report are on it. */
  intent: IntentView,
});
export type NeedsYouIntentItem = typeof NeedsYouIntentItem.Type;

/** A planner question of a goal, open. */
export const NeedsYouPlannerItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("planner_question"),
  goalId: Schema.String,
  question: PlannerQuestionView,
});
export type NeedsYouPlannerItem = typeof NeedsYouPlannerItem.Type;

/** A goal agent asks to message or stop a worker, and waits for the answer. */
export const NeedsYouCriticalItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("critical_action"),
  goalId: Schema.String,
  action: CriticalActionView,
  /** "Worker 2". */
  worker: Schema.String,
  /** What that worker's intent asks. */
  intentQuestion: Schema.String,
});
export type NeedsYouCriticalItem = typeof NeedsYouCriticalItem.Type;

/** A round no agent planned to its end: a safety filter or the model refused (round fallback1). */
export const NeedsYouRoundItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("round_stopped"),
  goalId: Schema.String,
  roundId: Schema.String,
  /** Its place among the goal's rounds, from 1. */
  roundNumber: Schema.Int,
  stopped: RoundStop,
  /** Whether the goal names a fallback main agent, so the page can point at the setting. */
  hasFallback: Schema.Boolean,
});
export type NeedsYouRoundItem = typeof NeedsYouRoundItem.Type;

/** A goal an agent that plans it paused (round savepause1), until it is resumed or over. */
export const NeedsYouPauseItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("goal_paused"),
  goalId: Schema.String,
  pause: GoalPauseView,
});
export type NeedsYouPauseItem = typeof NeedsYouPauseItem.Type;

/**
 * A question an agent asked with its own question tool, which holds its session until it is
 * answered in its chat. The goal agent's is in one of a goal's chats, the importer's in the
 * import's.
 */
export const NeedsYouAgentItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("agent_question"),
  questionId: Schema.String,
  /** What it asks, whole: one entry per question of the set, never empty. */
  questions: Schema.Array(Schema.String),
  /** The goal whose agent asks; null for the importer. */
  goalId: Schema.NullOr(Schema.String),
  /** The goal's chat session it is asked in; null for the importer. */
  goalSessionId: Schema.NullOr(Schema.String),
  /** The importer's session it is asked in, as its chat's address names it; null for a goal agent. */
  importerSessionId: Schema.NullOr(Schema.String),
});
export type NeedsYouAgentItem = typeof NeedsYouAgentItem.Type;

/** A constraint that waits: the target's, so under no goal. */
export const NeedsYouConstraintItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("constraint"),
  constraint: ConstraintView,
});
export type NeedsYouConstraintItem = typeof NeedsYouConstraintItem.Type;

export const NeedsYouItem = Schema.Union([
  NeedsYouIntentItem,
  NeedsYouPlannerItem,
  NeedsYouCriticalItem,
  NeedsYouRoundItem,
  NeedsYouPauseItem,
  NeedsYouAgentItem,
  NeedsYouConstraintItem,
]);
export type NeedsYouItem = typeof NeedsYouItem.Type;

/** `GET /targets/:targetId/needs-you`. */
export const NeedsYouView = Schema.Struct({
  /** Critical actions and agent questions first, an agent waits on those; then the longest wait. */
  items: Schema.Array(NeedsYouItem),
  /** The goals the items are under, each once. */
  goals: Schema.Array(GoalView),
  /** How many of the target's workers run now: what an empty list says instead. */
  runningWorkers: Schema.Int,
});
export type NeedsYouView = typeof NeedsYouView.Type;

/**
 * `GET /needs-you`: how much waits on each target, for the lists of targets. A target that
 * could not be read is **left out**: a list shows no number for it, never 0.
 */
export const NeedsYouCounts = Schema.Struct({
  targets: Schema.Array(
    Schema.Struct({ targetId: Schema.String, waiting: Schema.Int }),
  ),
});
export type NeedsYouCounts = typeof NeedsYouCounts.Type;
