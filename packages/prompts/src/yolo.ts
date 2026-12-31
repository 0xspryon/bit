/**
 * What bit says while a goal is in **YOLO mode** (round yolo1): nobody answers, and what would
 * wait for the operator is decided by the agents that plan the goal, and by bit.
 *
 * - {@link YOLO_RULES}: a section at the end of each role's protocol, in a round or a run that
 *   began in YOLO mode and in no other: with the mode off not a word is added anywhere.
 * - {@link waitingItemsSection}: what the main agent has to decide, at the top of its
 *   briefing, with what the operator overruled.
 * - {@link YOLO_GOAL_TASK}: the line of the goal agent's task.
 * - {@link PREPARE_YOLO_MESSAGE}: the message "Prepare in chat" puts in the composer.
 * - {@link yoloAnswerMessage}: what the operator answered to `request_yolo_mode`.
 *
 * Browser-safe.
 */
import {
  DECIDING_AGENT_WORDS,
  WAITING_DECISIONS,
  type DecidingAgent,
  type PlannerDecides,
  type WaitingDecision,
} from "@bit/contracts";

import { refusedWorkerWords, type WorkerBefore } from "./fallbackWorker";
import { wrapBitMessage } from "./tag";
import { cutToLine } from "./task";
import { neutraliseTag } from "./template";

/* ── The rules, by role ────────────────────────────────────────────────────── */

const YOLO_HEADING = "YOLO MODE IS ON FOR THIS GOAL";

/** What may be changed or deleted while nobody can be asked. */
const DATA_LINE = `Change or delete data of our own test accounts only. An account is ours when a fact, the
goal or the operator says so, or when an agent of ours registered it. Never assume it of
another account, and do not sign in as that one. Where a test would change or delete anything
else, use a harmless version of it that changes nothing, or leave the test out.`;

const MAIN_YOLO_RULE = `${YOLO_HEADING}

Nobody answers questions while this goal runs. What would wait for the operator, you
decide, and the operator reads it later. Where this section and a section above differ,
this one holds.
- Waiting items. When your briefing has a section WAITING FOR YOUR DECISION, decide every
  item it lists with decide_waiting(item_id, decision, reason).
  record_round_disposition is refused while one is left. When you cannot tell, decline or
  withdraw the item and say why.
- Questions. ask_operator is refused. Decide the question yourself: take the answer the
  evidence supports best and plan by it. What only the operator can know stays open: plan
  the work that does not need it. Write what you assumed in the note of the intent that
  rests on it, or in your rationale.
- Approval. An intent you flag for approval, and a side-quest you propose, start without
  one. Create only what you would run yourself.
- Data. ${DATA_LINE.replaceAll("\n", "\n  ")}
  Say in the note of such an intent what its worker may change.
- What the operator overruled is theirs. Plan by it, and do not decide it again.
`;

const CHALLENGER_YOLO_RULE = `${YOLO_HEADING}

Nobody answers questions while this goal runs: the round's main agent decides what would
wait for the operator. Draft what a worker can do without the operator, and write in the
draft what you assumed.
${DATA_LINE}
`;

const BUTLER_YOLO_RULE = `${YOLO_HEADING}

Nobody answers questions while this goal runs. You decide every constraint proposal of your
inbox yourself, policy rules too, with decide_constraint(constraint_id, decision, reason).
It stands in the place of judge_constraint, which you do not have in this round: where a
section above says to_operator or duplicate, decide as follows.
- approve a behavioural rule that its evidence shows, and a policy rule that prevents harm:
  without it a test could break something, touch what is not ours, or go against what the
  operator said.
- reject a rule its evidence does not show, a rule that only narrows what may be tested and
  names no harm, and a rule an approved constraint already says. Name that one in reason.
When you cannot tell whether a rule prevents harm, approve it. The operator reads each
decision later and can change it.
`;

const WORKER_YOLO_RULE = `${YOLO_HEADING}

Nobody answers questions while you work. Where you would ask, decide yourself: take the
reading the evidence supports best, carry on, and write what you assumed in the observation
or in the reason of your end_attempt.
${DATA_LINE}
Say in the reason of your end_attempt what you left out and why.
`;

export const YOLO_RULES = {
  main: MAIN_YOLO_RULE,
  challenger: CHALLENGER_YOLO_RULE,
  butler: BUTLER_YOLO_RULE,
  worker: WORKER_YOLO_RULE,
} as const;

/** The goal agent's task says it in one line, since it still talks with the operator. */
export const YOLO_GOAL_TASK =
  "YOLO mode is on: while this goal runs, the planner decides what would wait for the operator, instead of asking. The goal's Overview lists each decision with its reason and a button that overrules it. Only the operator turns YOLO mode off, with the switch on the goal's page. In this chat the operator does answer: ask them as you always do.";

/* ── What waits, for the main agent and its fallback ───────────────────────── */

/** One item the main agent decides, as its briefing lists it. */
export interface BriefedWaitingItem {
  readonly kind: PlannerDecides;
  readonly itemId: string;
  readonly intentId: string | null;
  readonly question: string;
  readonly why: string | null;
  readonly suggestedAnswers: readonly string[];
  /** Whose refusals left the intent without an answer (round workerfb1). */
  readonly refused?:
    readonly NonNullable<WorkerBefore["refused"]>[] | undefined;
  /** How many workers have begun it, and how many of the newest in a row recorded nothing. */
  readonly attempts: number;
  readonly fruitless: number;
}

/** One decision the operator overruled. */
export interface BriefedOverruled {
  readonly subjectId: string;
  readonly about: string;
  readonly decision: WaitingDecision;
  readonly agent: DecidingAgent;
  readonly roundNumber: number | null;
  /** The event that overruled it. */
  readonly overruledBy: string | null;
}

/** How many overruled decisions are listed; the rest are counted. What waits is listed whole. */
export const OVERRULED_MAX = 15;
/** How much of a question, a reason and an answer a line holds. */
const QUESTION_MAX = 400;

const said = (words: string): string =>
  `"${neutraliseTag(cutToLine(words.trim().replace(/\s+/gu, " "), QUESTION_MAX))}"`;

const KIND_WORDS: Readonly<Record<PlannerDecides, string>> = {
  approval: "a proposed intent that needs an approval",
  side_quest: "a proposed side-quest",
  planner_question: "a question to the operator, not answered",
  paused_for_you: "an intent whose worker stopped",
  outcome_unknown: "an intent whose worker ended without saying how it went",
};

const DECISION_MEANING: Readonly<Record<PlannerDecides, string>> = {
  approval: `"run" starts it, "decline" rejects it`,
  side_quest: `"run" starts it after the goal's own intents, "decline" rejects it`,
  planner_question: `"answer" settles it with your answer, "decline" puts it away`,
  paused_for_you: `"resume" lets a worker go on with it, "withdraw" gives it up`,
  outcome_unknown: `"resume" lets a worker go on with it, "withdraw" gives it up`,
};

/** A refused worker's observations are there, and no answer. */
const countedWords = (item: BriefedWaitingItem): string =>
  (item.refused ?? []).length === 0 ? "" : " that counts";

const workersWords = (item: BriefedWaitingItem): string =>
  item.fruitless === 0
    ? `${String(item.attempts)}, and the last one recorded an observation`
    : item.fruitless === item.attempts
      ? `${String(item.attempts)}, with nothing recorded${countedWords(item)}`
      : `${String(item.attempts)}, the last ${item.fruitless === 1 ? "one" : String(item.fruitless)} with nothing recorded${countedWords(item)}`;

const itemLines = (item: BriefedWaitingItem, at: number): readonly string[] => [
  `${String(at + 1)}. item_id ${item.itemId}: ${KIND_WORDS[item.kind]}`,
  `   ${said(item.question)}`,
  ...(item.why === null || item.why.trim() === ""
    ? []
    : [
        `   ${item.kind === "paused_for_you" || item.kind === "outcome_unknown" ? "How the last worker ended" : "Why it waits"}: ${said(item.why)}`,
      ]),
  ...((item.refused ?? []).length === 0
    ? []
    : [
        "   No answer: the models of its workers refused part of the test.",
        ...(item.refused ?? []).map(
          (each) => `   - ${refusedWorkerWords(each)}`,
        ),
        "   The same question to the same models ends the same way. Do not reword it to get it past them: give it to a worker on a model of another family, or withdraw it.",
      ]),
  ...(item.attempts === 0 ||
  (item.kind !== "paused_for_you" && item.kind !== "outcome_unknown")
    ? []
    : [`   Workers so far: ${workersWords(item)}.`]),
  ...(item.suggestedAnswers.length === 0
    ? []
    : [
        `   Answers suggested with it: ${item.suggestedAnswers.map(said).join(" or ")}`,
      ]),
  `   Decide ${WAITING_DECISIONS[item.kind].map((each) => `"${each}"`).join(" or ")}: ${DECISION_MEANING[item.kind]}.`,
];

const DECIDED_WORDS: Readonly<Record<WaitingDecision, string>> = {
  run: "to run it",
  decline: "to decline it",
  answer: "its answer",
  resume: "to resume it",
  withdraw: "to withdraw it",
  approve: "to approve it",
  reject: "to reject it",
  unchecked: "to go on without a check",
};

/** What the operator did instead, by the event that overruled the decision. */
const overruledWords = (by: string | null): string => {
  switch (by) {
    case "intent.rejected":
      return "withdrew it";
    case "intent.reopened":
      return "opened it again";
    case "plan.question.answered":
      return "answered it themselves";
    case "plan.question.reopened":
      return "opened the question again and will answer it";
    case "plan.question.dismissed":
      return "put the question away";
    case "constraint.retired":
    case "constraint.deleted":
      return "retired the rule";
    case "constraint.approved":
      return "approved the rule";
    default:
      return "decided it themselves";
  }
};

/**
 * What the main agent has to decide and what is no longer its to decide, for the top of its
 * briefing. Empty when there is neither.
 */
export const waitingItemsSection = (input: {
  readonly items: readonly BriefedWaitingItem[];
  readonly overruled: readonly BriefedOverruled[];
}): string => {
  const { items } = input;
  const overruled = input.overruled.slice(0, OVERRULED_MAX);
  return [
    ...(items.length === 0
      ? []
      : [
          `WAITING FOR YOUR DECISION (${String(items.length)})`,
          "",
          "Decide each of these with decide_waiting(item_id, decision, reason) before you record the round's disposition. Nobody else decides them.",
          "",
          ...items.flatMap(itemLines),
        ]),
    ...(overruled.length === 0
      ? []
      : [
          ...(items.length === 0 ? [] : [""]),
          `OVERRULED BY THE OPERATOR (${String(input.overruled.length)})`,
          "",
          "An agent of this goal decided these, and the operator then decided otherwise. The operator's word stands: plan by it, and do not decide it again.",
          "",
          ...overruled.map(
            (each) =>
              `- ${each.subjectId}, ${said(each.about)}: ${each.agent === "bit" ? "bit" : `the ${DECIDING_AGENT_WORDS[each.agent]}${each.roundNumber === null ? "" : ` of round ${String(each.roundNumber)}`}`} had decided ${DECIDED_WORDS[each.decision]}. The operator ${overruledWords(each.overruledBy)}.`,
          ),
          ...(input.overruled.length === overruled.length
            ? []
            : [
                `- … ${String(input.overruled.length - overruled.length)} earlier ones are not listed.`,
              ]),
        ]),
  ].join("\n");
};

/** One thing the round's main agent decided, for its fallback's list of what it recorded. */
export const decidedLine = (made: {
  readonly subjectId: string;
  readonly about: string;
  readonly decision: WaitingDecision;
  readonly reason: string;
}): string =>
  `decided ${DECIDED_WORDS[made.decision]}: item ${made.subjectId}, ${said(made.about)}, because ${said(made.reason)}`;

/** The one more line the fallback's rules get: what it may decide again. */
export const FALLBACK_YOLO_RULE = `- What the main agent decided with decide_waiting in this round stays. Decide an item again,
  with the same item_id, only where the refusal shaped that decision and nothing has
  started on it.
`;

/* ── The goal agent ────────────────────────────────────────────────────────── */

export const REQUEST_YOLO_DESCRIPTION = [
  "Ask the operator whether to turn on YOLO mode for this goal. In YOLO mode nobody is asked",
  "while the goal runs: the planner decides what would wait for the operator.",
  "",
  "You cannot turn it on. This shows the operator a question in this chat with Turn on and",
  "Not yet, and bit tells you in a message what they chose. Until then nothing has changed.",
  "",
  "Call it last, when the operator wants YOLO mode and you have saved what the goal needs to",
  "go on without them. If it is refused, nothing was asked: tell the operator what is missing.",
  "operation_id is yours: reuse it to retry safely.",
].join("\n");

export const REQUEST_YOLO_SUMMARY =
  "Two to four short sentences for the operator, who reads them in the question: what you saved for this goal, and what is still open, if anything.";

export const REQUEST_YOLO_NOTE =
  "Asked. YOLO mode is still off. The operator sees Turn on and Not yet in this chat, and bit tells you in a message what they chose. End your turn now.";

/**
 * What "Prepare in chat" puts in the goal chat's composer, for the operator to edit and send.
 * In the operator's words, as they send it.
 */
export const PREPARE_YOLO_MESSAGE = `I want to turn on YOLO mode for this goal: it then runs without asking me anything. Help me prepare it.

1. Read the goal, the scope, the facts and the constraints.
2. Ask me only about what could stop this goal while I am away and is not written down yet. For example: logins and test accounts, how long the lab or the target stays up, rate limits, where to look for the flag, what should pause the goal, and what agents may do with services they reach through our hosts.
3. Save what I answer: a fact with save_fact, a rule with save_constraint. What is neither, such as the scope or what agents may do with a reached service, only I can change: tell me where.
4. When nothing is left to ask, call request_yolo_mode.`;

/** What a goal-agent session is told about its `request_yolo_mode`. */
export const yoloAnswerMessage = (
  told:
    | { readonly outcome: "turned_on" }
    | { readonly outcome: "refused"; readonly because: string }
    | {
        readonly outcome: "not_yet";
        readonly operatorWords: string | undefined;
      }
    | {
        readonly outcome: "withdrawn";
        readonly because: string;
        /** YOLO mode is on all the same: the operator used the goal's switch. */
        readonly on: boolean;
      },
): string =>
  wrapBitMessage({
    kind: "yolo-answer",
    framing: ((): readonly string[] => {
      switch (told.outcome) {
        case "turned_on":
          return [
            "The operator chose Turn on: YOLO mode is on for this goal.",
            "From the next round on, the planner decides what would wait for the operator. Tell the operator so in one sentence. There is nothing else for you to do.",
          ];
        case "refused":
          return [
            `The operator chose Turn on, but bit could not turn YOLO mode on: ${neutraliseTag(told.because)}`,
            "YOLO mode is off. Tell the operator what is missing. When it is fixed and they still want it, call request_yolo_mode again.",
          ];
        case "not_yet":
          return [
            "The operator chose Not yet: YOLO mode is off.",
            ...(told.operatorWords === undefined ||
            told.operatorWords.trim() === ""
              ? [
                  "Do not ask again by yourself. Call request_yolo_mode again when the operator says that they want it.",
                ]
              : [
                  "Act on what they wrote. Call request_yolo_mode again when that is done.",
                  `${YOLO_OPERATOR_WORDS_PREFIX}${neutraliseTag(told.operatorWords.trim())}`,
                ]),
          ];
        case "withdrawn":
          return [
            `Your question about YOLO mode was withdrawn: ${neutraliseTag(told.because)}.`,
            told.on
              ? "YOLO mode is on for this goal. There is nothing for you to do."
              : "YOLO mode is off. Call request_yolo_mode again only when the operator still wants it.",
          ];
      }
    })().join("\n"),
  });

/** What introduces the operator's own words in that message. */
export const YOLO_OPERATOR_WORDS_PREFIX = "Their own words: ";
