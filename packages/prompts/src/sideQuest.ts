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
 *
 * Out of the letter is out (Follow-ups E, F8b review 3 RV3-N3, the operator's ruling): a
 * method or route the objective does not name is a side-quest even on a resource it names.
 * GLM's challenger and a Haiku main agent read "(GET/PUT …)" in an objective as the whole of
 * it and asked the operator about PATCH/DELETE on the same orders path; that is right — a
 * destructive verb should wait for the operator — so the rule now says it plainly.
 */
export const SIDE_QUEST_RULE = [
  "SIDE-QUESTS. What this goal reads from the goals it reads is there only to further THIS",
  "goal's objective. Anything you see there, or anywhere in the record, that is outside that",
  "objective but worth testing is a side-quest: do not make it an ordinary intent of this",
  "goal, and do not drop it. A method or route the objective does not name is outside its",
  "letter even on a resource the objective names — another verb on the same path, a DELETE",
  "included — so it is a side-quest too: the operator decides before anything sends it.",
  "A challenger saves it as a draft with save_draft, giving side_quest_why: why it is outside",
  "the objective and why it is worth testing. The round's main agent proposes it to the",
  "operator with propose_intent — passing from_draft_id when it came from a draft — or",
  "promotes the side-quest draft, which proposes it the same way; a draft is proposed once.",
  "A side-quest is not run unless the operator approves it. Never propose again one listed",
  "under Side-quests.",
].join("\n");

/**
 * A side-quest draft's line in the drafts a main agent is handed (fix 1, RV-M1): what it is,
 * the challenger's why, and what promoting it does.
 */
export const sideQuestDraftLine = (why: string): string =>
  `Side-quest, outside this goal's objective: ${why} Promote it, or propose it with propose_intent and from_draft_id: either proposes it to the operator, once; it is not run unless they approve it.`;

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
  "Proposed to the operator as outside this goal's objective — with propose_intent, or a side-quest draft promoted — one line each: id · state · question. A proposed one waits for the operator; a declined one is closed for the reason given. Propose neither again. An approved one is an ordinary intent, listed with the intents.";

/** The line that counts the side-quests a fitted briefing left out, and names the read. */
export const sideQuestsLeftOutLine = (count: number): string =>
  `… ${String(count)} more side-quest${count === 1 ? " is" : "s are"} not listed here, so that this task reaches you in one piece: list_intents(include_finished: true) lists every intent a page at a time, a side-quest with its side_quest_why and a declined one with its declined_reason.`;

/**
 * How a question is compared when a side-quest is proposed (F8b item 2; fix 1, RV-N1): spacing
 * trimmed and collapsed, and (fix 2, RV2-N1) the sentence's closing `?`, `!` or `.` dropped
 * when it follows a word, so "…to alice?" and "…to alice ." are one question. Case is kept — a
 * path is case-sensitive, so `/api/Admin/Export` and `/api/admin/export` are two questions —
 * and so is any punctuation inside the question, a trailing slash included.
 *
 * Only after a word (Follow-ups C, F8b review 3 RV3-N1): marks that end a path are part of
 * it. "Does GET /files/..?" asks about a traversal and "Does GET /files/?" about the
 * directory; stripping the run after the slash made them one key, so the second was answered
 * with the first, and a decline of one refused the other.
 *
 * Or after a closing bracket or quote (Follow-ups D, RV-L1): a question that ends with what it
 * names — "(GET /api/orders/{id})?", "`DELETE /orders/{id}`?", "'root'?" — still ends as a
 * sentence. 7 of 15 model-written questions ending in `?` in past live databases end with
 * `)?`. Never after `/` or `.`, which end a path.
 */
export const sideQuestKey = (question: string): string =>
  question
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/(?<=[\p{L}\p{N})\]}'"`’”])\s?[?!.]+$/u, "");
