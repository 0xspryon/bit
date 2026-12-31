/**
 * The words of the Needs you page (round needsyou, A21): what an item is called, the headline
 * and the lines it is decided from, and where its link goes. Pure, so the page and its tests
 * read the same strings.
 */
import {
  NO_ANSWER_REFUSED,
  TRIAGE_CAUSE_LABELS,
  WHOLE_TARGET_LABEL,
  goalIsOpen,
  roundStopHeadline,
  stageWords,
  type GoalView,
  type IntentView,
  type NeedsYouItem,
  type ReportReviewFailedView,
  type TriageView,
  GOAL_PAUSER_WORDS,
} from "@bit/contracts";

import { dayText } from "./dates";
import { ageText } from "./goalFormat";
import { refusalLine } from "./intentText";
import type { Place } from "./place";
import { questionParts } from "./questionText";

/** One line under the headline: a quiet label, and what it says. */
export interface NeedsYouLine {
  readonly label?: string;
  readonly text: string;
  /** Never cut: what is decided is this text itself. */
  readonly whole?: boolean;
}

export interface NeedsYouText {
  /** What kind of thing it is, then any marks: "Intent approval", "Side-quest". */
  readonly chips: readonly string[];
  /** An agent holds its session until this is settled. */
  readonly agentWaits: boolean;
  /** At most three lines of the page, unless {@link whole}. */
  readonly headline: string;
  /** What the headline leaves out, read under "Read all"; "" for none. */
  readonly rest: string;
  /** A question somebody asks is shown whole from the start (never cut). */
  readonly whole: boolean;
  readonly lines: readonly NeedsYouLine[];
}

const CHIPS: Readonly<Record<NeedsYouItem["kind"], string>> = {
  approval: "Intent approval",
  side_quest: "Intent approval",
  triage_pending: "Triage pending",
  report_waiting: "Report review failed",
  outcome_unknown: "Outcome unknown",
  paused_for_you: "Paused for you",
  planner_question: "Planner question",
  critical_action: "Critical action",
  agent_question: "Agent question",
  constraint: "Constraint",
  round_stopped: "Planner round refused",
  goal_paused: "Goal paused",
};

/** The claim a triage item is about, on its intent. */
export const triageOf = (item: NeedsYouItem): TriageView | undefined =>
  item.kind === "triage_pending"
    ? (item.intent.triagePending ?? []).find(
        (each) => each.triageId === item.subjectId,
      )
    : undefined;

/** The report a report item is about, on its intent. */
export const reportOf = (
  item: NeedsYouItem,
): ReportReviewFailedView | undefined =>
  item.kind === "report_waiting"
    ? (item.intent.reportsWaiting ?? []).find(
        (each) => each.reportId === item.subjectId,
      )
    : undefined;

const requests = (count: number): string =>
  `${String(count)} cited request${count === 1 ? "" : "s"}`;

/** "Attempt 2" of the intent's newest attempt that ran; `undefined` when none did. */
const lastAttempt = (
  intent: IntentView,
): { readonly words: string | undefined; readonly stoppedByYou: boolean } => {
  const last = intent.attemptList.findLast(
    (attempt) => attempt.startRefusal === null,
  );
  return {
    words: last === undefined ? undefined : `Attempt ${String(last.number)}`,
    stoppedByYou:
      last?.stop != null && (last.stop.by ?? "operator") === "operator",
  };
};

const linesOf = (item: NeedsYouItem): readonly NeedsYouLine[] => {
  switch (item.kind) {
    case "approval":
    case "side_quest": {
      const why = item.intent.promotion?.approvalReason ?? "";
      return why === "" ? [] : [{ label: "Why it needs approval", text: why }];
    }
    case "triage_pending": {
      const triage = triageOf(item);
      if (triage === undefined) return [];
      return [
        {
          label: "Could not be checked",
          text: [
            ...(triage.cause === null
              ? []
              : [TRIAGE_CAUSE_LABELS[triage.cause].toLowerCase()]),
            requests(triage.requests.length),
          ].join(" · "),
        },
        ...(triage.reason === null ? [] : [{ text: triage.reason }]),
      ];
    }
    case "report_waiting": {
      const report = reportOf(item);
      return report === undefined
        ? []
        : [{ label: "Cause", text: report.failure }];
    }
    case "outcome_unknown": {
      const { words } = lastAttempt(item.intent);
      return [
        {
          text: `${words ?? "Its last attempt"} ended without bit learning the result.`,
        },
      ];
    }
    case "paused_for_you": {
      // Nobody stopped it: its workers' models refused (round workerfb1).
      const refused = item.intent.refusedWorkers;
      if (refused !== undefined)
        return refused.flatMap((each) => [
          {
            label: `Worker ${String(each.index + 1)}`,
            text: `${refusalLine(each)}.`,
          },
          ...(each.quote === null
            ? []
            : [{ label: "It wrote", text: `“${each.quote}”` }]),
        ]);
      const { words, stoppedByYou } = lastAttempt(item.intent);
      return [
        {
          text: `${stoppedByYou ? "You stopped it" : "It stopped"} ${words === undefined ? "before its first attempt" : `after ${words}`}. It won't start again on its own.`,
        },
      ];
    }
    case "planner_question": {
      const { why, suggestedAnswers } = item.question;
      return [
        ...(why === "" ? [] : [{ label: "Why it asks", text: why }]),
        ...(suggestedAnswers.length === 0
          ? []
          : [
              {
                label: "Suggested",
                text: suggestedAnswers.map((each) => `“${each}”`).join(" · "),
                whole: true,
              },
            ]),
      ];
    }
    case "critical_action":
      return [
        ...(item.intentQuestion === ""
          ? []
          : [{ label: "Intent", text: item.intentQuestion }]),
        ...(item.action.message === null
          ? []
          : [
              {
                label: "Message",
                text: `“${item.action.message}”`,
                whole: true,
              },
            ]),
        ...(item.action.why === ""
          ? []
          : [{ label: "Why", text: item.action.why }]),
      ];
    case "round_stopped": {
      const { stopped, hasFallback } = item;
      const words = stageWords(stopped);
      return [
        {
          label: `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`,
          text: stopped.words,
        },
        ...(stopped.quote === null
          ? []
          : [{ label: "It wrote", text: `“${stopped.quote}”` }]),
        {
          text:
            stopped.kind === "fallback"
              ? "The main agent was refused before it. What both created stays."
              : hasFallback
                ? "Its fallback main agent could not take over. The round's page says why."
                : "This goal has no fallback main agent. With one, a model of another family takes over.",
        },
      ];
    }
    case "goal_paused":
      // Its round, reason and constraint hold links: the item draws them itself.
      return [];
    case "agent_question":
      return [
        {
          text:
            item.goalId === null
              ? "The importer asks in its chat."
              : "The goal agent asks in its chat.",
        },
      ];
    case "constraint": {
      const { constraint } = item;
      const duplicate = constraint.duplicateOf;
      return [
        { label: "Covers", text: constraint.nodePath ?? WHOLE_TARGET_LABEL },
        ...(duplicate === null
          ? []
          : [
              {
                label: "Repeats",
                text: `“${duplicate.rule}”${
                  duplicate.decidedAt === null
                    ? ""
                    : ` · approved ${dayText(duplicate.decidedAt)}`
                }`,
              },
            ]),
        ...(constraint.why === null
          ? []
          : [{ label: "Why", text: constraint.why }]),
      ];
    }
  }
};

/** What the item is about, whole: its headline is cut from this. */
const subjectOf = (item: NeedsYouItem): string => {
  switch (item.kind) {
    case "triage_pending":
      return triageOf(item)?.testedClaim ?? item.intent.question;
    case "report_waiting":
      return reportOf(item)?.claim ?? item.intent.question;
    case "planner_question":
      return item.question.question;
    case "critical_action":
      return item.action.kind === "stop"
        ? `The goal agent wants to stop ${item.worker}`
        : `The goal agent wants to send ${item.worker} a message`;
    case "agent_question":
      return item.questions.join("\n");
    case "constraint":
      return item.constraint.rule;
    case "round_stopped":
      return `Round ${String(item.roundNumber)}: ${roundStopHeadline(item.stopped).toLowerCase()}`;
    case "goal_paused":
      // "bit" keeps its own spelling at the start of a line (round yolo1).
      return `${GOAL_PAUSER_WORDS[item.pause.agent].replace(/^the /u, "The ")} paused the goal`;
    default:
      return item.intent.question;
  }
};

/** An item in the page's words. `goal` is the one it is under, when that is known. */
export const needsYouText = (
  item: NeedsYouItem,
  goal: Pick<GoalView, "status"> | undefined,
): NeedsYouText => ({
  chips: [
    item.kind === "constraint" && item.constraint.duplicateOf !== null
      ? "Duplicate constraint"
      : item.kind === "paused_for_you" &&
          item.intent.refusedWorkers !== undefined
        ? NO_ANSWER_REFUSED
        : CHIPS[item.kind],
    ...(item.kind === "side_quest" ? ["Side-quest"] : []),
    ...(goal !== undefined && !goalIsOpen(goal.status) ? ["Goal ended"] : []),
  ],
  agentWaits: item.kind === "critical_action" || item.kind === "agent_question",
  ...questionParts(subjectOf(item)),
  whole: item.kind === "planner_question" || item.kind === "agent_question",
  lines: linesOf(item),
});

/** "waiting 3 h", "waiting since 21 Dec"; under a minute it has just started. */
export const waitingWords = (since: number, now: number): string => {
  const age = ageText(since, now);
  return age === "now"
    ? "just now"
    : / (?:min|h)$/u.test(age)
      ? `waiting ${age}`
      : `waiting since ${age}`;
};

/** "just now", "3 min ago", else the time: how long ago an item was settled. */
export const settledWords = (at: number, now: number): string => {
  const age = ageText(at, now);
  return age === "now"
    ? "just now"
    : / (?:min|h)$/u.test(age)
      ? `${age} ago`
      : age;
};

/** Where an item's link goes, and what the link is called. */
export const needsYouLink = (
  item: NeedsYouItem,
  targetId: string,
): { readonly label: string; readonly place: Place } => {
  switch (item.kind) {
    case "constraint":
      return {
        label: "Open in Constraints",
        place: { kind: "section", targetId, section: "constraints" },
      };
    case "planner_question":
      // Questions from the planner stand on the goal's Overview.
      return {
        label: "Open the planner question",
        place: {
          kind: "goal",
          targetId,
          goalId: item.goalId,
          tab: "overview",
        },
      };
    case "agent_question":
      return {
        label: "Open the chat",
        place:
          item.goalId === null
            ? item.importerSessionId === null
              ? { kind: "newChat", targetId }
              : { kind: "chat", targetId, sessionId: item.importerSessionId }
            : {
                kind: "goal",
                targetId,
                goalId: item.goalId,
                tab: "chat",
                ...(item.goalSessionId === null
                  ? {}
                  : { session: item.goalSessionId }),
              },
      };
    case "round_stopped":
      return {
        label: "Open the round",
        place: {
          kind: "goal",
          targetId,
          goalId: item.goalId,
          tab: "planner",
          round: item.roundId,
        },
      };
    case "goal_paused":
      // The reason and Resume are here already: the link is to the round that paused it.
      return {
        label: `Open round ${String(item.pause.roundNumber)} in the Planner tab`,
        place: {
          kind: "goal",
          targetId,
          goalId: item.goalId,
          tab: "planner",
          round: item.pause.roundId,
        },
      };
    case "critical_action":
      return {
        label: "Open the intent",
        place: {
          kind: "intent",
          targetId,
          goalId: item.goalId,
          intentId: item.action.intentId,
        },
      };
    default:
      return {
        label: "Open the intent",
        place: {
          kind: "intent",
          targetId,
          goalId: item.goalId,
          intentId: item.intent.intentId,
        },
      };
  }
};
