/**
 * What was decided for the operator, as Overview lists it (round yolo1): each decision with
 * the one act that overrules it as things stand.
 */
import type { DecisionOverrule, WaitingDecisionView } from "@bit/contracts";

import type { StoredDecision } from "../persistence/yoloStore";

/**
 * What overrules a decision now, or null: it is overruled already, its subject has moved on
 * — the work it let run runs or is over — or its goal has ended. A rule is the target's, so
 * it is retired or approved whatever became of the goal.
 */
export const overruleOf = (
  made: Pick<StoredDecision, "decision" | "overruledAt" | "subjectState">,
  goalOpen: boolean,
): DecisionOverrule | null => {
  if (made.overruledAt !== null) return null;
  const at = made.subjectState;
  switch (made.decision) {
    case "approve":
      return at === "approved" ? "retire_constraint" : null;
    case "reject":
      return at === "rejected" ? "approve_constraint" : null;
    case "run":
    case "resume":
      return goalOpen && at === "open" ? "withdraw_intent" : null;
    case "withdraw":
      return goalOpen && at === "rejected" ? "reopen_intent" : null;
    case "answer":
      return goalOpen && at === "answered" ? "change_answer" : null;
    case "decline":
      return !goalOpen
        ? null
        : at === "rejected"
          ? "reopen_intent"
          : at === "withdrawn"
            ? "change_answer"
            : null;
    case "unchecked":
      return at === "pending" || at === "review_failed" ? "check_it" : null;
  }
};

export const decisionView = (
  made: StoredDecision,
  goalOpen: boolean,
): WaitingDecisionView => ({
  decisionId: made.decisionId,
  kind: made.kind,
  subjectId: made.subjectId,
  intentId: made.intentId,
  about: made.about,
  decision: made.decision,
  answer: made.answer,
  reason: made.reason,
  agent: made.agent,
  roundId: made.roundId,
  roundNumber: made.roundNumber,
  decidedAt: made.decidedAt,
  overruledAt: made.overruledAt,
  overrule: overruleOf(made, goalOpen),
});
