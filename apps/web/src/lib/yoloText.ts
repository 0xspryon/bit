/**
 * YOLO mode in bit's words (round yolo1): what was decided for the operator, by whom, and
 * what the button that overrules it says. One wording for Overview's list and Round details.
 */
import {
  DECIDING_AGENT_WORDS,
  type GoalYoloView,
  type WaitingDecisionView,
} from "@bit/contracts";

/** What a decision did: "Declined the side-quest". */
export const decisionWords = (
  decision: Pick<WaitingDecisionView, "kind" | "decision">,
): string => {
  const { kind, decision: made } = decision;
  switch (kind) {
    case "approval":
      return made === "run" ? "Approved an intent" : "Declined an intent";
    case "side_quest":
      return made === "run" ? "Approved a side-quest" : "Declined a side-quest";
    case "planner_question":
      return made === "answer"
        ? "Answered the planner's question"
        : "Dropped the planner's question";
    case "paused_for_you":
      return made === "resume"
        ? "Resumed a stopped worker"
        : "Withdrew the intent of a stopped worker";
    case "outcome_unknown":
      return made === "resume"
        ? "Resumed an intent whose outcome was unknown"
        : "Withdrew an intent whose outcome was unknown";
    case "constraint":
      return made === "approve"
        ? "Approved a constraint"
        : "Rejected a constraint";
    case "triage_pending":
      return "Left a positive unchecked";
    case "report_waiting":
      return "Left a report unchecked";
  }
};

/** Who decided: "Main agent", "Butler", "bit" — its name as the product spells it. */
export const deciderWords = (
  decision: Pick<WaitingDecisionView, "agent">,
): string => {
  const words = DECIDING_AGENT_WORDS[decision.agent];
  return decision.agent === "bit"
    ? words
    : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** What became of it since: an unchecked one was checked, any other was overruled. */
export const overruledWords = (
  decision: Pick<WaitingDecisionView, "decision">,
): string =>
  decision.decision === "unchecked" ? "Checked since" : "Overruled by you";

/** The mark beside a goal's status, and what it says on hover. */
export const yoloMark = (
  yolo: GoalYoloView,
): {
  readonly label: string;
  readonly title: string;
  readonly warns: boolean;
} =>
  yolo.fallbackProblem === undefined
    ? {
        label: "YOLO",
        title:
          "YOLO mode is on: nothing of this goal waits for you. What was decided for you is on its Overview.",
        warns: false,
      }
    : {
        label: "YOLO · no fallback",
        title: `YOLO mode is on, but the fallback main agent cannot stand in now: ${yolo.fallbackProblem}`,
        warns: true,
      };
