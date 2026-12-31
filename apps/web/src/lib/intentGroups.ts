/**
 * The Intents tab's four groups (round intentgroups, A22): Needs you, Running, Up next and
 * Finished. Each intent is in exactly one. What needs the operator is the server's
 * (`IntentView.needsYou`) and comes before its status; nothing here decides it again.
 */
import {
  NO_ANSWER_REFUSED,
  TRIAGE_CAUSE_LABELS,
  isDeclinedProposal,
  type IntentStatus,
  type IntentView,
  type NeedsYouKind,
} from "@bit/contracts";

import { reviewFailedRowWords } from "./reportsText";

export const INTENT_GROUPS = [
  "needs_you",
  "running",
  "up_next",
  "finished",
] as const;
export type IntentGroup = (typeof INTENT_GROUPS)[number];

/** A group's heading; on a goal that has ended nothing is next any more. */
export const intentGroupLabel = (
  group: IntentGroup,
  goalEnded: boolean,
): string =>
  group === "needs_you"
    ? "Needs you"
    : group === "running"
      ? "Running"
      : group === "finished"
        ? "Finished"
        : goalEnded
          ? "Not run"
          : "Up next";

/** Whether bit still checks something of an open intent: a positive, or a report. */
const beingChecked = (
  intent: Pick<IntentView, "triagePending" | "reports">,
): boolean =>
  (intent.triagePending ?? []).length > 0 ||
  (intent.reports ?? []).some(
    (report) =>
      report.state === "received" ||
      report.state === "triaging" ||
      report.state === "reviewing",
  );

export const intentGroupOf = (
  intent: Pick<IntentView, "status" | "needsYou" | "triagePending" | "reports">,
): IntentGroup => {
  if ((intent.needsYou ?? []).length > 0) return "needs_you";
  switch (intent.status) {
    case "claimed":
      return "running";
    case "open":
      return beingChecked(intent) ? "running" : "up_next";
    case "proposed":
      return "up_next";
    default:
      return "finished";
  }
};

/** When a finished intent ended. */
export const finishedAt = (
  intent: Pick<IntentView, "completedAt" | "statusChangedAt">,
): number => intent.completedAt ?? intent.statusChangedAt;

/** When the operator was first asked about it. */
const waitingSince = (intent: Pick<IntentView, "needsYou">): number =>
  intent.needsYou?.[0]?.since ?? 0;

/** A row the operator just approved or declined: it keeps the place it was decided in. */
export interface SettledRow {
  readonly intentId: string;
  readonly group: IntentGroup;
  /** Since when it waited: its place among the rows of Needs you. */
  readonly since: number;
}

/**
 * The goal's intents by group, in each group's own order: the longest wait first; running in
 * the server's order; up next by its place in line, those without one after them; the newest
 * ending first.
 */
export const groupIntents = (
  intents: readonly IntentView[],
  settled?: SettledRow,
): Readonly<Record<IntentGroup, readonly IntentView[]>> => {
  const groups: Record<IntentGroup, IntentView[]> = {
    needs_you: [],
    running: [],
    up_next: [],
    finished: [],
  };
  const isSettled = (intent: IntentView): boolean =>
    intent.intentId === settled?.intentId;
  for (const intent of intents)
    groups[
      settled !== undefined && isSettled(intent)
        ? settled.group
        : intentGroupOf(intent)
    ].push(intent);
  const since = (intent: IntentView): number =>
    settled !== undefined && isSettled(intent)
      ? settled.since
      : waitingSince(intent);
  groups.needs_you.sort((a, b) => since(a) - since(b));
  groups.up_next.sort(
    (a, b) => (a.runsNext ?? Infinity) - (b.runsNext ?? Infinity) || 0,
  );
  groups.finished.sort((a, b) => finishedAt(b) - finishedAt(a));
  return groups;
};

/** One result a finished intent can have, as Finished's heading counts it. */
export interface FinishedResult {
  readonly label: string;
  readonly status: IntentStatus;
  readonly count: number;
}

/**
 * How many finished intents there are per result, by their stored status: a confirmed finding
 * intent is Positive here, whatever its row calls it. A declined proposal and a rejected open
 * intent are two results. None at 0.
 */
export const finishedResults = (
  finished: readonly IntentView[],
): readonly FinishedResult[] => {
  const of = (
    label: string,
    status: IntentStatus,
    is: (intent: IntentView) => boolean = () => true,
  ): FinishedResult => ({
    label,
    status,
    count: finished.filter((intent) => intent.status === status && is(intent))
      .length,
  });
  return [
    of("Positive", "completed_positive"),
    of("Negative", "completed_negative"),
    of("Inconclusive", "completed_inconclusive"),
    of("Declined", "rejected", isDeclinedProposal),
    of("Rejected", "rejected", (intent) => !isDeclinedProposal(intent)),
    of("Closed by planner", "closed_by_planner"),
  ].filter((result) => result.count > 0);
};

/** One thing an intent waits on the operator for, in the row's words. */
export interface NeedWords {
  readonly kind: NeedsYouKind;
  readonly subjectId: string;
  readonly since: number;
  /** In place of the intent's status, for a thing the status does not say. */
  readonly label?: string;
  readonly words: string;
}

/** What an intent waits on the operator for, longest wait first, as its row says it. */
export const needsWords = (intent: IntentView): readonly NeedWords[] =>
  (intent.needsYou ?? []).map((need) => {
    switch (need.kind) {
      case "approval":
      case "side_quest":
        return { ...need, words: "waiting for approval" };
      case "triage_pending": {
        const cause = (intent.triagePending ?? []).find(
          (triage) => triage.triageId === need.subjectId,
        )?.cause;
        return {
          ...need,
          label: "Triage pending",
          words:
            cause === null || cause === undefined
              ? "could not be checked"
              : TRIAGE_CAUSE_LABELS[cause].toLowerCase(),
        };
      }
      case "report_waiting": {
        const failed = (intent.reportsWaiting ?? []).find(
          (report) => report.reportId === need.subjectId,
        );
        return {
          ...need,
          label: failed?.stage === "triage" ? "Triage failed" : "Review failed",
          words:
            failed === undefined
              ? "the report could not be checked"
              : reviewFailedRowWords(failed),
        };
      }
      case "outcome_unknown":
        return { ...need, words: "outcome unknown · last attempt" };
      case "paused_for_you":
        // Its workers were refused and nothing counts as an answer (round workerfb1).
        return intent.refusedWorkers === undefined
          ? { ...need, words: "paused for you" }
          : {
              ...need,
              label: NO_ANSWER_REFUSED,
              words: "waits for your decision",
            };
      // The goal's chat asks the first two, and a round or a paused goal is under no intent;
      // no intent's row carries them.
      case "planner_question":
      case "critical_action":
      case "round_stopped":
      case "goal_paused":
        return { ...need, words: "asked in Chat" };
    }
  });
