/**
 * Side-quests (findings loop F8b): what a planner sees that is outside its goal's objective.
 *
 * A goal reads the goals the operator linked it to (surface tree ST4) at the same level as its
 * own record. That view serves **this** goal's objective only. A direction it shows that is
 * outside the objective is not this goal's work: the round's main agent proposes it to the
 * operator with `propose_intent`, it waits as `proposed` whatever the goal's approval setting,
 * and the operator approves it (it opens in this goal) or declines it with a reason. Proposed
 * and declined ones keep one line each in the briefing, so no round proposes one twice.
 *
 * Every word here is bit's own and locked: the rule sits in the briefing a stage reads, which
 * no template edits.
 */
import { cutToLine, INTENT_LINE_QUESTION_MAX } from "./task";

/**
 * The planner rule (F8b item 1), printed beside what a goal reads from its linked goals — at
 * the head of the briefing's Observations — whenever the goal reads one.
 */
export const SIDE_QUEST_RULE = [
  "SIDE-QUESTS. What this goal reads from the goals it reads is there only to further THIS",
  "goal's objective. Anything you see there, or anywhere in the record, that is outside that",
  "objective but worth testing is a side-quest: do not draft it or create it as an intent of",
  "this goal, and do not drop it. The round's main agent proposes it to the operator with",
  "propose_intent, saying why it is outside the objective and why it is worth testing; a",
  "challenger names it in its output for the main agent. A side-quest is not run unless the",
  "operator approves it. Never propose again one listed under Side-quests.",
].join("\n");

/** How long a declined side-quest's reason may run on its one line. */
export const SIDE_QUEST_REASON_MAX = 300;

/** One side-quest as its briefing line needs it. */
export interface SideQuestLineInput {
  readonly id: string;
  readonly question: string;
  /** `proposed`, or declined with the operator's reason. */
  readonly declinedReason?: string | undefined;
}

/**
 * `- <id> · proposed · <question>` or `- <id> · declined: <reason> · <question>`: one line,
 * the reason and the question each cut short (F8b item 4).
 */
export const sideQuestLine = (input: SideQuestLineInput): string =>
  [
    `- ${input.id}`,
    input.declinedReason === undefined
      ? "proposed, waiting for the operator"
      : `declined: ${cutToLine(input.declinedReason, SIDE_QUEST_REASON_MAX)}`,
    cutToLine(input.question, INTENT_LINE_QUESTION_MAX),
  ].join(" · ");

/** The lines under the Side-quests heading, before the list. */
export const SIDE_QUESTS_INTRO =
  "Proposed to the operator with propose_intent as outside this goal's objective, one line each: id · state · question. A proposed one waits for the operator; a declined one is closed for the reason given. Propose neither again. An approved one is an ordinary intent, listed with the intents.";

/** The line that counts the side-quests a fitted briefing left out, and names the read. */
export const sideQuestsLeftOutLine = (count: number): string =>
  `… ${String(count)} more side-quest${count === 1 ? " is" : "s are"} not listed here, so that this task reaches you in one piece: list_intents(include_finished: true) lists every intent a page at a time, a side-quest with its side_quest_why and a declined one with its declined_reason.`;

/**
 * How a question is compared when a side-quest is proposed (F8b item 2): Unicode NFKC, case
 * folded, whitespace collapsed, trailing punctuation dropped. Two proposals that differ only
 * in those are the same question; any other difference makes them two.
 */
export const sideQuestKey = (question: string): string =>
  question
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\s.?!;:,]+$/u, "");
