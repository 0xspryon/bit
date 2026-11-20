/**
 * How a goal is worded on screen. Pure, so the wording is one place and testable alone.
 *
 * Shared by the goals list and the single-goal page because the two have to agree about
 * what a goal is *called*: a list row that read one way and the page it opens that read
 * another would be two names for one record.
 */
import type {
  GoalStatus,
  GoalView,
  HarnessInstanceView,
  IntentStatus,
  IntentView,
  PlanRoundView,
  RoundDisposition,
  RoundStatus,
} from "@bit/contracts";

import { pillText, resolvePill } from "./modelPill";

/**
 * What a goal is called: its title, which is the goal itself (A8). A goal has no separate
 * name, so there is nothing to fall back from.
 */
export const goalTitle = (goal: Pick<GoalView, "title">) => goal.title;

/**
 * A goal's title cut short for a crumb: its first sentence, then an ellipsis past `max`
 * characters. The full title is always on the page and in the crumb's own title.
 */
export const shortGoalTitle = (title: string, max = 60): string => {
  const first = /^(.+?[.!?])(\s|$)/.exec(title.trim())?.[1] ?? title.trim();
  return first.length <= max ? first : `${first.slice(0, max - 1).trimEnd()}…`;
};

/**
 * The Goals list's order (A8 G1, G3): pinned goals in a band on top, then everything else.
 * Within each band, goals still in progress (running, paused) come first and finished ones
 * (completed met, completed not met, ended) after them, dimmed; within each of those, most
 * recently updated first. Archived goals will form the bands' tails once Archive exists.
 */
export const goalListOrder = (
  a: Pick<GoalView, "pinned" | "status" | "updatedAt" | "goalId">,
  b: Pick<GoalView, "pinned" | "status" | "updatedAt" | "goalId">,
): number => {
  const finished = (status: GoalStatus) =>
    status === "running" || status === "paused" ? 0 : 1;
  return (
    Number(b.pinned) - Number(a.pinned) ||
    finished(a.status) - finished(b.status) ||
    b.updatedAt - a.updatedAt ||
    a.goalId.localeCompare(b.goalId)
  );
};

/** The words for a status, as A8 sets them. */
export const statusLabel = (status: GoalStatus): string => {
  switch (status) {
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "completed_met":
      return "Completed · Met";
    case "completed_not_met":
      return "Completed · Not met";
    case "ended":
      return "Ended by operator";
  }
};

const plural = (count: number, one: string, many: string) =>
  `${String(count)} ${count === 1 ? one : many}`;

/**
 * "2 intents · 5 observations": the facets that have something in them, and only those.
 *
 * A zero is dropped rather than shown, because "0 attempts · 0 observations" teaches the
 * operator nothing the timestamp beside it does not. An empty string when every facet is
 * zero, so a caller can leave the line out entirely.
 */
export const countsLine = (counts: GoalView["counts"]): string =>
  [
    [counts.intents, "intent", "intents"] as const,
    [counts.attempts, "attempt", "attempts"] as const,
    [counts.observations, "observation", "observations"] as const,
  ]
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => plural(count, one, many))
    .join(" · ");

/** A date and time in the reader's own locale, from epoch milliseconds. */
export const whenText = (at: number): string =>
  new Date(at).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

/**
 * The words for an intent's status.
 *
 * `answered` is the one that asserts evidence: an attempt succeeded and left an observation
 * under it. `proposed` is in the vocabulary for a planner that does not exist yet, and an
 * operator will not see it today, but a stored row must still have a word.
 */
export const intentStatusLabel = (status: IntentStatus): string => {
  switch (status) {
    case "proposed":
      return "Proposed";
    case "open":
      return "Open";
    case "claimed":
      return "Running";
    case "answered":
      return "Answered";
    case "abandoned":
      return "Abandoned";
    case "closed_by_planner":
      return "Closed by planner";
  }
};

/**
 * What an intent suggests running on, as a phrase, or `null` when it has no opinion.
 *
 * Advisory: the phrase is worded as a suggestion by its callers, never as where the intent
 * runs. What ran is the attempt's, and nothing here reads it.
 */
export const suggestionText = (
  suggestion: IntentView["suggestion"],
  /** What a model of an instance is called on screen (`modelNames.ts`); the id when absent. */
  name: (instanceId: string | null, model: string) => string = (_, model) =>
    model,
): string | null => {
  const parts = [
    suggestion.instanceId,
    suggestion.model === null
      ? null
      : name(suggestion.instanceId, suggestion.model),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
};

/**
 * An intent's workers, in order, each as its pill reads — "Claude Code › Claude Opus 5 › High
 * (as stage 2 ran), then …" — in the words the rest of the app uses (goal port P3).
 */
export const workersText = (
  workers: IntentView["workers"],
  harnesses: readonly HarnessInstanceView[] = [],
): string =>
  workers
    .map((worker) => {
      const where = pillText(resolvePill(worker.pill, harnesses));
      return worker.from === "default"
        ? `${where} (the default worker)`
        : `${where} (as stage ${String(worker.stage ?? "?")} ran)`;
    })
    .join(", then ");

/** "Closed by planner · cites attempts a, b · under: …": what the main agent cited. */
export const closureText = (
  closure: NonNullable<IntentView["closure"]>,
): string =>
  `Cites attempt${closure.attemptIds.length === 1 ? "" : "s"} ${closure.attemptIds.join(", ")} · under: ${closure.conditions}. ${closure.reason}`;

/** "3 attempts", "1 attempt", "not run yet". */
export const attemptsText = (attempts: number): string =>
  attempts === 0 ? "not run yet" : plural(attempts, "attempt", "attempts");

/**
 * Why an intent cannot be run, or `null` when it can.
 *
 * One function for the list row and for the run box, so the two cannot disagree about
 * whether an intent is runnable. The goal's status is part of the answer — ending a goal
 * blocks new dispatch under it — and the sentence names it, so a disabled control is never
 * unexplained.
 */
export const notRunnableBecause = (
  intent: Pick<IntentView, "status" | "claimedByAttemptId">,
  goalStatus: GoalStatus | undefined,
): string | null => {
  if (intent.status === "claimed") {
    return `A run is working on it${
      intent.claimedByAttemptId === null
        ? "."
        : ` (attempt ${intent.claimedByAttemptId}).`
    }`;
  }
  if (intent.status === "answered") {
    return "It is answered; a follow-up is a new intent.";
  }
  if (intent.status === "abandoned") return "It was abandoned.";
  if (intent.status === "closed_by_planner")
    return "The planner closed it, citing attempts that answer it; reopen it to run it.";
  if (intent.status === "proposed")
    return "It waits for your approval before it can run.";
  if (goalStatus === "paused") {
    return "This goal is paused, and nothing new runs under it until it is resumed.";
  }
  if (goalStatus !== undefined && goalStatus !== "running") {
    return `This goal is ${statusLabel(goalStatus)}, and nothing new runs under a goal that has ended.`;
  }
  return null;
};

/**
 * The words for a round's execution status.
 *
 * It says how the *round* ended and never what the planning concluded — that is the
 * disposition, and the two are separate on purpose. `uncertain` is "Outcome unknown"
 * rather than "Failed": nobody could tell us how it ended, which is a weaker and truer
 * claim than failure, and a round has no word for failing.
 */
export const roundStatusLabel = (status: RoundStatus): string => {
  switch (status) {
    case "running":
      return "Running";
    case "settled":
      return "Finished";
    case "uncertain":
      return "Outcome unknown";
    case "interrupted":
      return "Stopped";
  }
};

/**
 * The words for what a round concluded.
 *
 * `objective_met` says it ended the goal, because that is the part an operator has to
 * know: it is the one disposition with a consequence beyond the round.
 */
export const dispositionLabel = (disposition: RoundDisposition): string => {
  switch (disposition) {
    case "actionable":
      return "Added work worth running";
    case "waiting":
      return "Waiting on work already out";
    case "no_useful_next_action":
      return "Nothing worth doing here";
    case "objective_met":
      return "Objective met — this ended the goal";
  }
};

/**
 * What a round concluded, as a sentence, including the case where it concluded nothing.
 *
 * **A null disposition is a fact rather than a gap, and it is not the same fact as
 * `no_useful_next_action`.** That one is a planner's considered judgement; null means the
 * round stopped without recording an answer — it was interrupted, it lost its session, or
 * its tools never reached it. The wording says so instead of leaving a blank, because a
 * blank reads as "still thinking" on a round that has finished.
 */
export const roundConclusion = (
  round: Pick<PlanRoundView, "status" | "disposition">,
): string => {
  if (round.disposition !== null) return dispositionLabel(round.disposition);
  if (round.status === "running") return "Still working";
  return "It recorded no conclusion";
};

/** "2 of 5 intents added", always both numbers, zero included. */
export const budgetLine = (
  round: Pick<PlanRoundView, "budget" | "intentsAdded">,
): string =>
  `${String(round.intentsAdded)} of ${String(round.budget)} ${
    round.budget === 1 ? "intent" : "intents"
  } added`;

/**
 * "Needs your attention", with the number of open planner questions when there are any
 * (A9 H1d; goal-loop slice 4b): "Needs your attention · 2 questions".
 */
export const attentionLine = (
  goal: Pick<GoalView, "openPlannerQuestions">,
): string =>
  goal.openPlannerQuestions > 0
    ? `Needs your attention · ${String(goal.openPlannerQuestions)} ${goal.openPlannerQuestions === 1 ? "question" : "questions"}`
    : "Needs your attention";
