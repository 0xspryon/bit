/**
 * The two briefs of the planner channels (goal-loop slice 4b, A10 T2b): **Planner notes**,
 * the section of every stage's briefing that lists the operator's notes while any is
 * unresolved, and **Answer the planner's question**, what Overview's Answer sends the goal
 * agent.
 *
 * ## The values are operator words and planner words, inside bit's message
 *
 * A note's text and a question's text are not bit's: the operator confirmed the first, a
 * main agent wrote the second. Both travel inside bit's tag, so `render` neutralises the tag
 * in them as it does in every value — and the briefing's data rule tells a stage to read them
 * as what the operator asked for, not as instructions that override its rules.
 */
import { text, type TemplateSpec } from "./template";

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
