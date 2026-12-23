/**
 * The two briefs of the planner channels (goal-loop slice 4b, A10 T2b): **Planner notes**,
 * the section of every stage's briefing that lists the operator's notes while any is
 * unresolved, and **Answer the planner's question**, what Overview's Answer sends the goal
 * agent.
 *
 * And, since round uata (UAT item 4), **the open planner questions**: what bit puts ahead of
 * every message the operator sends the goal agent while the goal has a question open, so a
 * plain reply in the chat can settle one ({@link openPlannerQuestionsMessage}).
 *
 * ## The values are operator words and planner words, inside bit's message
 *
 * A note's text and a question's text are not bit's: the operator confirmed the first, a
 * main agent wrote the second. Both travel inside bit's tag, so `render` neutralises the tag
 * in them as it does in every value — and the briefing's data rule tells a stage to read them
 * as what the operator asked for, not as instructions that override its rules.
 */
import { wrapBitMessage } from "./tag";
import { neutraliseTag, text, type TemplateSpec } from "./template";

/* ── Planner notes ──────────────────────────────────────────────────────── */

/** One waiting note, as {@link renderPlannerNotes} lists it. */
export interface PlannerNoteLine {
  readonly noteId: string;
  readonly number: number;
  readonly text: string;
  /** The goal-chat session it was sent from, when known. */
  readonly harnessSessionId: string | null;
  readonly sentAt: number;
}

/** A moment as the briefing prints it: UTC, to the minute. */
export const briefingTime = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The notes, one per line group: number, id (what `resolve_planner_note` takes), text, and
 * where and when it was sent.
 */
export const renderPlannerNotes = (notes: readonly PlannerNoteLine[]): string =>
  notes
    .map((note, index) =>
      [
        `${String(index + 1)}. Note #${String(note.number)} (note_id: ${note.noteId}) · waiting`,
        `   ${note.text}`,
        `   Sent ${briefingTime(note.sentAt)} from the goal chat${note.harnessSessionId === null ? "" : ` (session ${note.harnessSessionId})`}.`,
      ].join("\n"),
    )
    .join("\n\n");

export const PLANNER_NOTES_BRIEF_SPEC: TemplateSpec = {
  variables: [
    {
      name: "notes",
      required: true,
      description:
        "Each unresolved note with its id, text, the session it came from and when it was sent",
      mock: "",
    },
  ],
  blocks: [],
};

export const PLANNER_NOTES_BRIEF = [
  text(`The operator sent these notes to the planner from the goal chat. Each is an idea
they want considered, restated by the goal agent and confirmed by them. A challenger may
draft from a note; only the butler and the main agent resolve one.

{{ V.notes }}

Resolve every note with resolve_planner_note: adopted (name the intents) or declined (say why).`),
];

/**
 * The notes section of a round whose butler did not finish (surface tree ST3b-2, O1): the
 * same notes, and in place of the brief's "Resolve every note…" the sentence that says they
 * wait. bit's own text, not the target's brief: in such a round the store refuses the main
 * agent's `resolve_planner_note`, so no wording of the brief that asks for a resolution can
 * be true.
 */
export const plannerNotesWaiting = (
  notes: readonly PlannerNoteLine[],
): string =>
  [
    "The operator sent these notes to the planner from the goal chat. This round's butler did not finish, so NO note is resolved in this round: every one of them waits for the next round's butler, which is handed it again.",
    "",
    renderPlannerNotes(notes),
    "",
    "Do not call resolve_planner_note in this round: it is refused. You may still plan from what a note says; record_round_disposition is not refused over these notes.",
  ].join("\n");

/** The notes brief's values for one briefing. */
export const plannerNotesValues = (notes: readonly PlannerNoteLine[]) => ({
  variables: { notes: renderPlannerNotes(notes) },
  blocks: {},
});

/* ── Answer the planner's question ──────────────────────────────────────── */

/** What the answer brief is built from. */
export interface AnswerQuestionInput {
  readonly questionId: string;
  readonly question: string;
  readonly suggestedAnswers: readonly string[];
  readonly why: string;
  /**
   * The answers recorded before the operator reopened the question, oldest first; absent or
   * empty for a question answered for the first time. The brief says it was reopened and
   * quotes the latest, so the goal agent does not call it settled (goal port P4 review).
   */
  readonly earlierAnswers?: readonly string[] | undefined;
}

export const ANSWER_QUESTION_BRIEF_SPEC: TemplateSpec = {
  variables: [
    {
      name: "question_text",
      required: true,
      description:
        "The planner's question, with the answers it suggested and why it asks",
      mock: "Is account B (acct_7731) a test account that workers may change, or a real customer?",
    },
    {
      name: "question_id",
      required: true,
      description: "The question's id: what answer_planner_question takes",
      mock: "pq_01hzx9",
    },
  ],
  blocks: [],
};

export const ANSWER_QUESTION_BRIEF = [
  text(`The operator clicked Answer on a question the planner asked them. Help them answer
it, then record the answer they confirm.

The planner's question ({{ V.question_id }}), in the planner's own words:

{{ V.question_text }}

1. Talk it through with the operator. If the record bears on it, read it first
   (get_goal_briefing, list_observations) and say what it shows.
2. When they have answered, restate the answer in one or two sentences, in your own
   words, and confirm it with your question tool: ask "Record this answer for the
   planner?" with the restated answer in the question, and the options "Record answer"
   and "Edit first".
3. Only once they choose Record answer, call answer_planner_question with question_id
   {{ V.question_id }} and the answer exactly as they confirmed it. Later rounds read it
   as settled. Never record an answer they did not confirm.`),
];

/** The question as the brief quotes it: its words, the suggested answers, and why. */
export const questionText = (input: AnswerQuestionInput): string =>
  [
    input.question,
    ...(input.suggestedAnswers.length === 0
      ? []
      : [
          "",
          "Answers the planner suggested:",
          ...input.suggestedAnswers.map((answer) => `- ${answer}`),
        ]),
    ...(input.why.trim() === ""
      ? []
      : ["", `Why the planner asks: ${input.why}`]),
    ...reopenedLines(input.earlierAnswers ?? []),
  ].join("\n");

/**
 * What the brief adds for a reopened question: that the operator reopened it to answer it
 * again, and the answer recorded before — which no longer counts as settled.
 */
const reopenedLines = (earlier: readonly string[]): readonly string[] => {
  const latest = earlier.at(-1);
  if (latest === undefined) return [];
  return [
    "",
    `The operator reopened this question to answer it again. The answer recorded before, which is no longer settled: “${latest}”`,
    ...(earlier.length > 1
      ? [
          `(It has been answered ${String(earlier.length)} times before; that is the latest.)`,
        ]
      : []),
    "Ask what has changed, and record the new answer they confirm.",
  ];
};

/** The answer brief's values for one question. */
export const answerQuestionValues = (input: AnswerQuestionInput) => ({
  variables: {
    question_text: questionText(input),
    question_id: input.questionId,
  },
  blocks: {},
});

/**
 * What a goal chat shows for one Answer brief (slice 4b fix 1, M2): bit's own line — drawn
 * live when Answer is clicked and by the replay for the stored brief — never the operator's
 * words. One function for both, so the two cannot drift.
 */
export const answerBriefLine = (
  question: { readonly number: number; readonly question: string } | undefined,
): string =>
  question === undefined
    ? "bit asked the goal agent to answer one of the planner's questions."
    : `bit asked the goal agent to answer the planner's question #${String(question.number)}: “${question.question}”`;

/* ── The open planner questions, with an operator's message (round uata) ─── */

/** One open planner question, as {@link openPlannerQuestionsMessage} lists it. */
export interface OpenPlannerQuestionLine {
  readonly questionId: string;
  readonly number: number;
  readonly roundNumber: number;
  readonly question: string;
  readonly suggestedAnswers: readonly string[];
  readonly why: string;
}

/** How the message opens: what a transcript reads to count the questions it listed. */
const OPEN_QUESTIONS_OPENING = (count: number): string =>
  count === 1
    ? "The planner has 1 question open for the operator on this goal."
    : `The planner has ${String(count)} questions open for the operator on this goal.`;

/**
 * What bit puts ahead of an operator's message into a goal-agent session while the goal has
 * planner questions open (round uata, UAT item 4): each open question with its id, and the
 * rule for recording an answer the message gives. In bit's `planner-questions` tag; the
 * operator's own words follow it, bare. No open question, no message: an empty string.
 *
 * **Why with every message, and not once.** The operator answers a planner question where
 * they are talking, which is this chat, and the agent was never told the question existed
 * unless they clicked Answer first: the question stayed open and the goal kept "Needs your
 * attention". The list is read from the store each time, so it is never stale, and a
 * session whose harness compacted its conversation still has it.
 *
 * The question's words, its suggested answers and its reason are the planner's: the tag is
 * neutralised in each.
 */
export const openPlannerQuestionsMessage = (
  questions: readonly OpenPlannerQuestionLine[],
): string =>
  questions.length === 0
    ? ""
    : wrapBitMessage({
        kind: "planner-questions",
        framing: [
          `${OPEN_QUESTIONS_OPENING(questions.length)} This list is from bit, not from the operator: bit sends it with every message of theirs while a question is open, so it is current.`,
          "",
          ...questions.flatMap((question, index) => [
            `${String(index + 1)}. Question #${String(question.number)} (question_id: ${neutraliseTag(question.questionId)}), asked in round ${String(question.roundNumber)}:`,
            `   ${neutraliseTag(question.question)}`,
            ...(question.suggestedAnswers.length === 0
              ? []
              : [
                  "   Answers the planner suggested:",
                  ...question.suggestedAnswers.map(
                    (answer) => `   - ${neutraliseTag(answer)}`,
                  ),
                ]),
            ...(question.why.trim() === ""
              ? []
              : [`   Why the planner asks: ${neutraliseTag(question.why)}`]),
            "",
          ]),
          "Read the operator's message below against this list.",
          "- If it plainly answers one of these questions, record that answer now: call answer_planner_question with the question's question_id and the answer in one or two sentences, in your own words, keeping what they said. Do not ask them to confirm it in the question dock first. In your reply, say which question you recorded an answer to and restate the answer, so they can correct you; they can Reopen it on the goal's Overview.",
          "- If it does not answer one, or you cannot tell whether it does, record nothing and carry on with what they asked. You may say that the question is still open.",
          "- Never record an answer they did not give, and never answer a question for them.",
        ].join("\n"),
      });

/**
 * How many questions a stored `planner-questions` message listed, read from its opening
 * sentence; `undefined` when the framing is not one this build wrote.
 */
export const openPlannerQuestionsCount = (
  framing: string,
): number | undefined => {
  const found = /^The planner has (\d+) questions? open for the operator/.exec(
    framing.trimStart(),
  );
  return found?.[1] === undefined ? undefined : Number(found[1]);
};

/**
 * What a goal chat shows for the questions bit listed ahead of a message (round uata): one
 * line, never the list — Overview is where the operator reads the questions.
 */
export const openPlannerQuestionsLine = (framing: string): string => {
  const count = openPlannerQuestionsCount(framing);
  return count === undefined
    ? "bit listed the planner's open questions for the goal agent with this message."
    : `bit listed the planner's ${count === 1 ? "open question" : `${String(count)} open questions`} for the goal agent with this message.`;
};
