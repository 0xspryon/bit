/**
 * The planner channels' rows (goal-loop slice 4b): **planner questions** a round's main agent
 * asks the operator (`ask_operator`), the answers the goal agent records for them
 * (`answer_planner_question`), and **planner notes** the goal agent sends the planner
 * (`send_planner_note`) that a main agent resolves (`resolve_planner_note`). Merged into the
 * target's `ObservationStore` the way `chainStore.ts` is.
 *
 * ## Authority, checked inside each write's transaction
 *
 * - A **main agent's** write (ask, resolve) needs its round still `running` under the fence
 *   its credential was minted against, and the round to be this target's and goal's — the
 *   same fences `store.checkRoundAuthority` holds a disposition to. A challenger's credential
 *   never reaches these: its endpoint does not list the tools, and the caller kind is checked
 *   again in the handlers.
 * - A **goal agent's** write (send a note, record an answer) needs its goal to be this
 *   target's and still open (running or paused). There is no fence: a goal credential has
 *   none (see `GoalCaller`).
 *
 * ## A round's notes are fixed when it opens
 *
 * {@link takeNotes} runs inside `openRound`'s transaction and writes one `round_notes` row per
 * note the round's briefing listed that is still waiting. `resolve_planner_note` resolves only
 * a note in that set, so a note sent mid-round waits for the next round, and
 * {@link unresolvedRoundNotes} is what `record_round_disposition` is refused on — unless the
 * round's butler did not finish (surface tree ST3b-1, fix round 1), when the main agent is
 * told to leave the notes it cannot carry out. A round that ends without resolving its
 * notes changes nothing about them: they stay `waiting`, and the next round takes them
 * again.
 *
 * ## Delivery honesty
 *
 * A note is "sent" when its row is written, and resolved only when a main agent's resolve
 * succeeds; nothing here writes `adopted` any other way. A question is answered only by the
 * goal agent's call, after the operator confirmed the answer in the dock — a prompt-level
 * confirmation, made reviewable by the record: the answer, the chat it came from, and Reopen.
 */
import type {
  PlannerNoteView,
  PlannerQuestionAnswerView,
  PlannerQuestionView,
  RoundNoteView,
} from "@bit/contracts";
import {
  PLANNER_QUESTIONS_PER_ROUND,
  butlerDidNotFinish,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { DatabaseError, asDatabaseError } from "./sql";

/**
 * A planner-channel write this store declined, in words the agent can act on.
 *
 * - `unauthorized` — the caller's round or goal is not this target's or goal's;
 * - `stale` — the round is no longer running, or was superseded; the goal has ended;
 * - `conflict` — an `operation_id` reused with different input;
 * - `question_limit` — this round has asked {@link PLANNER_QUESTIONS_PER_ROUND} questions;
 * - `duplicate_question` — the same question is already open, or already answered;
 * - `unknown_question` / `unknown_note` — no such question or note under this goal;
 * - `question_not_open` — the question is answered or withdrawn (dismissed by the operator);
 * - `note_not_in_round` — the note was not waiting when this round started;
 * - `note_resolved` — the note is already adopted or declined;
 * - `notes_unresolved` — a disposition while notes the round took are still waiting;
 * - `items_undecided` — a disposition in YOLO mode while an item the round's briefing listed
 *   still waits for a decision (round yolo1);
 * - `butler_unfinished` — the main agent resolving a note in a round whose butler did not
 *   finish: every note of that round waits for the next round's butler;
 * - `invalid` — intents that are not this goal's, an `adopted` naming none, a `declined`
 *   with no reason.
 */
export class ChannelWriteRefused extends Schema.TaggedError<ChannelWriteRefused>()(
  "ChannelWriteRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "stale",
      "conflict",
      "question_limit",
      "duplicate_question",
      "unknown_question",
      "unknown_note",
      "question_not_open",
      "note_not_in_round",
      "note_resolved",
      "notes_unresolved",
      "items_undecided",
      "nobody_answers",
      "butler_unfinished",
      "invalid",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** A main agent writing: its round credential's fields. Structural, as `chainStore.ts`'s. */
export interface ChannelRoundWriter {
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly roundFence: number;
  /** The round's fallback main agent, which may resolve a note its main agent resolved. */
  readonly fallback?: true | undefined;
}

/** A goal agent writing: its goal credential's fields. */
export interface ChannelGoalWriter {
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  /**
   * The goal-agent session writing (slice 6a): its harness session is what a note or an
   * answer records. Absent: the goal's first session, whose id is the goal's own.
   */
  readonly goalSessionId?: string | undefined;
}

type AppendEvent = (input: {
  readonly kind: string;
  readonly targetId: string;
  readonly callerScope: string | null;
  readonly intentId: string | null;
  readonly attemptId: string | null;
  readonly operation: string;
  readonly operationId: string | null;
  readonly subjectId: string;
  readonly payload: unknown;
  readonly recordedAt: number;
}) => Effect.Effect<unknown, unknown>;

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a planner question or note could not be read or written",
            cause: error,
          });

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

/** A question's, an answer's or a note's id, derived from who wrote it and its operation id. */
export const derivedChannelId = (
  prefix: "pq" | "pqa" | "pn",
  callerScope: string,
  operationId: string,
): string =>
  `${prefix}_${new Bun.CryptoHasher("sha256")
    .update(`${callerScope}:${prefix}:${operationId}`)
    .digest("hex")
    .slice(0, 26)}`;

/** A question as a duplicate check compares it: case, spacing and punctuation folded. */
export const questionKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const StringList = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeList = (value: string | null): readonly string[] => {
  if (value === null) return [];
  const decoded = Schema.decodeUnknownOption(StringList)(value);
  return Option.isSome(decoded) ? decoded.value : [];
};

const QuestionRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  number: Schema.Int,
  round_id: Schema.String,
  round_number: Schema.Int,
  stage: Schema.Int,
  question: Schema.String,
  suggested_answers: Schema.String,
  why: Schema.String,
  intent_ids: Schema.String,
  state: Schema.Literals(["open", "answered", "withdrawn"]),
  asked_at: Schema.Finite,
});

const AnswerRow = Schema.Struct({
  question_id: Schema.String,
  answer: Schema.String,
  harness_session_id: Schema.NullOr(Schema.String),
  answered_at: Schema.Finite,
  reopened_at: Schema.NullOr(Schema.Finite),
  agent: Schema.NullOr(Schema.Literals(["main", "fallback"])),
  round_number: Schema.NullOr(Schema.Int),
});

/** `planner_notes.state` as 0044 stores it: `done` is the butler's, `goal_ended` the goal's end. */
const NoteStateColumn = Schema.Literals([
  "waiting",
  "adopted",
  "declined",
  "done",
  "goal_ended",
]);

const NoteRow = Schema.Struct({
  id: Schema.String,
  goal_id: Schema.String,
  number: Schema.Int,
  text: Schema.String,
  intent_ids: Schema.String,
  harness_session_id: Schema.NullOr(Schema.String),
  sent_at: Schema.Finite,
  state: NoteStateColumn,
  outcome_reason: Schema.NullOr(Schema.String),
  resolved_intent_ids: Schema.NullOr(Schema.String),
  resolved_round_id: Schema.NullOr(Schema.String),
  resolved_round_number: Schema.NullOr(Schema.Int),
  resolved_at: Schema.NullOr(Schema.Finite),
});

const NoteRoundRow = Schema.Struct({
  note_id: Schema.String,
  round_id: Schema.String,
  round_number: Schema.Int,
});

/**
 * A round's number among its goal's rounds, as a constant SQL fragment (no value is ever
 * put in it; `alias` is one of this module's own table aliases): every round of the same
 * goal that started before it, or at the same moment with an id not after it. The ordering
 * `goalSelect`'s `ended_round_number` uses.
 */
const ROUND_NUMBER = (
  alias: string,
) => `(SELECT COUNT(*) FROM planner_rounds AS earlier
     WHERE earlier.goal_id = ${alias}.goal_id
       AND (earlier.started_at < ${alias}.started_at
            OR (earlier.started_at = ${alias}.started_at AND earlier.id <= ${alias}.id)))`;

/** A waiting note, as a briefing lists it and a round takes it. */
export interface WaitingNote {
  readonly noteId: string;
  readonly number: number;
  readonly text: string;
  readonly harnessSessionId: string | null;
  readonly sentAt: number;
}

/** A question as a briefing lists it: settled with its answer, open, or dismissed by the operator (round uata fix). */
export interface BriefingQuestion {
  readonly questionId: string;
  readonly number: number;
  readonly question: string;
  readonly state: "open" | "answered" | "dismissed";
  readonly answer: string | null;
  readonly answeredAt: number | null;
  /** The round whose agent answered it for the operator, in YOLO mode (round yolo1). */
  readonly answeredByRound?: number | undefined;
  /** An agent's answer the operator has since replaced or reopened. */
  readonly agentsEarlierAnswer?: string | undefined;
}

export const makePlannerChannelOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  /** A round's stages, as the chain store reads them: what says its butler did not finish. */
  readonly roundStages: (
    roundId: string,
  ) => Effect.Effect<Parameters<typeof butlerDidNotFinish>[0], DatabaseError>;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  const inTx = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("transaction")));

  const transaction = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, Exclude<E, { _tag: "SqlError" }> | DatabaseError> =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) =>
          (error as { _tag?: string })._tag === "SqlError"
            ? asDatabaseError("transaction")(error as never)
            : (error as Exclude<E, { _tag: "SqlError" }>),
        ),
      );

  /* ── Receipts ──────────────────────────────────────────────────────────── */

  const selectReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      request_hash: Schema.String,
      result: Schema.String,
    }),
    execute: (key) =>
      sql`SELECT request_hash, result FROM command_receipts WHERE key = ${key}`,
  });

  /** A receipt's stored result, or `undefined` when this operation is new. */
  const replayed = (key: string, requestHash: string) =>
    Effect.gen(function* () {
      const existing = yield* inTx(selectReceipt(key));
      if (Option.isNone(existing)) return undefined;
      if (existing.value.request_hash !== requestHash) {
        return yield* new ChannelWriteRefused({
          reason: "conflict",
          detail:
            "this operation_id was already used with different input; use a new operation_id for a new write",
        });
      }
      return JSON.parse(existing.value.result) as unknown;
    });

  const writeReceipt = (input: {
    readonly key: string;
    readonly callerScope: string;
    readonly operation: string;
    readonly operationId: string;
    readonly requestHash: string;
    readonly result: unknown;
    readonly at: number;
  }) =>
    inTx(sql`INSERT INTO command_receipts (
          key, caller_scope, operation, operation_id, request_hash, result, created_at
        ) VALUES (
          ${input.key}, ${input.callerScope}, ${input.operation}, ${input.operationId},
          ${input.requestHash}, ${JSON.stringify(input.result)}, ${input.at}
        )`);

  const event = (input: Parameters<AppendEvent>[0]) =>
    inTx(deps.appendEvent(input));

  /* ── Authority ─────────────────────────────────────────────────────────── */

  const RoundAuthority = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      target_id: Schema.String,
      goal_id: Schema.String,
      status: Schema.String,
      write_fence: Schema.Int,
      main_stage: Schema.NullOr(Schema.Int),
      number: Schema.Int,
    }),
    execute: (roundId) =>
      sql`SELECT r.target_id AS target_id, r.goal_id AS goal_id, r.status AS status,
                 r.write_fence AS write_fence,
                 (SELECT stage FROM round_stages
                    WHERE round_stages.round_id = r.id
                      AND (kind = 'main' OR (kind = 'fallback' AND started_at IS NOT NULL))
                    ORDER BY stage DESC LIMIT 1) AS main_stage,
                 ${sql.literal(ROUND_NUMBER("r"))} AS number
            FROM planner_rounds AS r WHERE r.id = ${roundId}`,
  });

  const checkRound = (writer: ChannelRoundWriter, write: string) =>
    Effect.gen(function* () {
      const found = yield* inTx(RoundAuthority(writer.roundId));
      if (
        Option.isNone(found) ||
        found.value.target_id !== writer.targetId ||
        found.value.goal_id !== writer.goalId
      ) {
        return yield* new ChannelWriteRefused({
          reason: "unauthorized",
          detail: `round ${writer.roundId} is not registered for this target and goal, so it may not ${write}; nothing was recorded`,
        });
      }
      if (found.value.status !== "running") {
        return yield* new ChannelWriteRefused({
          reason: "stale",
          detail: `round ${writer.roundId} is ${found.value.status}; a round's authority ends with it, so nothing was recorded`,
        });
      }
      if (found.value.write_fence !== writer.roundFence) {
        return yield* new ChannelWriteRefused({
          reason: "stale",
          detail: `round ${writer.roundId} was superseded (fence ${String(found.value.write_fence)}, this credential ${String(writer.roundFence)}); nothing was recorded`,
        });
      }
      return {
        stage: found.value.main_stage ?? 1,
        number: found.value.number,
      };
    });

  const GoalAuthority = SqlSchema.findOneOption({
    Request: Schema.Struct({
      goalId: Schema.String,
      goalSessionId: Schema.String,
    }),
    Result: Schema.Struct({
      target_id: Schema.String,
      status: Schema.String,
      harness_session_id: Schema.NullOr(Schema.String),
    }),
    // The writer's own goal-agent session (slice 6a): a goal has several.
    execute: ({ goalId, goalSessionId }) =>
      sql`SELECT goals.target_id AS target_id, goals.status AS status,
                 goal_sessions.harness_session_id AS harness_session_id
            FROM goals LEFT JOIN goal_sessions
              ON goal_sessions.goal_id = goals.id AND goal_sessions.id = ${goalSessionId}
           WHERE goals.id = ${goalId}`,
  });

  const checkGoal = (writer: ChannelGoalWriter, write: string) =>
    Effect.gen(function* () {
      const found = yield* inTx(
        GoalAuthority({
          goalId: writer.goalId,
          goalSessionId: writer.goalSessionId ?? writer.goalId,
        }),
      );
      if (Option.isNone(found) || found.value.target_id !== writer.targetId) {
        return yield* new ChannelWriteRefused({
          reason: "unauthorized",
          detail: `goal ${writer.goalId} is not registered for this target, so this agent may not ${write}; nothing was recorded`,
        });
      }
      if (found.value.status !== "running" && found.value.status !== "paused") {
        return yield* new ChannelWriteRefused({
          reason: "stale",
          detail: `goal ${writer.goalId} is ${found.value.status}; nothing is sent or answered under an ended goal, so nothing was recorded`,
        });
      }
      return { harnessSessionId: found.value.harness_session_id };
    });

  const GoalIntents = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (goalId) => sql`SELECT id FROM intents WHERE goal_id = ${goalId}`,
  });

  /** Refuses any id that is not an intent of this goal, naming each. */
  const checkIntents = (goalId: string, ids: readonly string[], what: string) =>
    Effect.gen(function* () {
      if (ids.length === 0) return;
      const known = new Set(
        (yield* inTx(GoalIntents(goalId))).map((row) => row.id),
      );
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        return yield* new ChannelWriteRefused({
          reason: "invalid",
          detail: `${unknown.join(", ")} ${unknown.length === 1 ? "is not an intent" : "are not intents"} of this goal, so ${what} was NOT recorded. list_intents names this goal's intents; an intent you promoted this round is there too.`,
        });
      }
    });

  const nextQuestionNumber = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ next: Schema.Int }),
    execute: (goalId) =>
      sql`SELECT COALESCE(MAX(number), 0) + 1 AS next FROM planner_questions
           WHERE goal_id = ${goalId}`,
  });
  const nextNoteNumber = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ next: Schema.Int }),
    execute: (goalId) =>
      sql`SELECT COALESCE(MAX(number), 0) + 1 AS next FROM planner_notes
           WHERE goal_id = ${goalId}`,
  });

  /* ── Planner questions ─────────────────────────────────────────────────── */

  const questionSelect = `SELECT q.id AS id, q.goal_id AS goal_id, q.number AS number,
        q.round_id AS round_id, ${ROUND_NUMBER("r")} AS round_number, q.stage AS stage,
        q.question AS question, q.suggested_answers AS suggested_answers, q.why AS why,
        q.intent_ids AS intent_ids, q.state AS state, q.asked_at AS asked_at
      FROM planner_questions AS q JOIN planner_rounds AS r ON r.id = q.round_id`;

  const QuestionsOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: QuestionRow,
    execute: (goalId) =>
      sql`${sql.literal(questionSelect)} WHERE q.goal_id = ${goalId} ORDER BY q.number`,
  });

  const QuestionById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: QuestionRow,
    execute: (questionId) =>
      sql`${sql.literal(questionSelect)} WHERE q.id = ${questionId}`,
  });

  const AnswersOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: AnswerRow,
    execute: (goalId) =>
      sql`SELECT a.question_id AS question_id, a.answer AS answer,
                 a.harness_session_id AS harness_session_id,
                 a.answered_at AS answered_at, a.reopened_at AS reopened_at,
                 a.agent AS agent,
                 CASE WHEN r.id IS NULL THEN NULL
                   ELSE ${sql.literal(ROUND_NUMBER("r"))} END AS round_number
            FROM planner_question_answers AS a
            JOIN planner_questions AS q ON q.id = a.question_id
            LEFT JOIN planner_rounds AS r ON r.id = a.round_id
           WHERE q.goal_id = ${goalId}
           ORDER BY a.answered_at, a.id`,
  });

  const AnswerById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ reopened_at: Schema.NullOr(Schema.Finite) }),
    execute: (answerId) =>
      sql`SELECT reopened_at FROM planner_question_answers WHERE id = ${answerId}`,
  });

  const RoundQuestionCount = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ asked: Schema.Int }),
    execute: (roundId) =>
      sql`SELECT COUNT(*) AS asked FROM planner_questions WHERE round_id = ${roundId}`,
  });

  const answerView = (
    row: typeof AnswerRow.Type,
  ): PlannerQuestionAnswerView => ({
    answer: row.answer,
    confirmedBy: row.agent ?? "operator",
    ...(row.round_number === null ? {} : { roundNumber: row.round_number }),
    harnessSessionId: row.harness_session_id,
    // Titles are the harness's, read by the route that shows them (never stored here).
    chatTitle: null,
    answeredAt: row.answered_at,
    reopenedAt: row.reopened_at,
  });

  const questionView = (
    row: typeof QuestionRow.Type,
    answers: readonly (typeof AnswerRow.Type)[],
  ): PlannerQuestionView => {
    const mine = answers.filter((answer) => answer.question_id === row.id);
    const current = mine.find((answer) => answer.reopened_at === null);
    return {
      questionId: row.id,
      goalId: row.goal_id,
      number: row.number,
      question: row.question,
      suggestedAnswers: decodeList(row.suggested_answers),
      why: row.why,
      intentIds: decodeList(row.intent_ids),
      roundId: row.round_id,
      roundNumber: row.round_number,
      stage: row.stage,
      askedAt: row.asked_at,
      state: row.state,
      answer:
        row.state === "answered" && current !== undefined
          ? answerView(current)
          : null,
      earlierAnswers: mine
        .filter((answer) => answer.reopened_at !== null)
        .map(answerView),
    };
  };

  /** One goal's planner questions, newest first. */
  const plannerQuestions = (
    goalId: string,
  ): Effect.Effect<readonly PlannerQuestionView[], DatabaseError> =>
    Effect.gen(function* () {
      const rows = yield* query(QuestionsOfGoal(goalId));
      const answers = yield* query(AnswersOfGoal(goalId));
      return rows
        .map((row) => questionView(row, answers))
        .sort((a, b) => b.number - a.number);
    });

  /** What a briefing says of an answer an agent gave: that it stands, or that it did. */
  const agentsPart = (
    view: PlannerQuestionView,
  ): Pick<BriefingQuestion, "answeredByRound" | "agentsEarlierAnswer"> => {
    if (view.answer?.roundNumber !== undefined)
      return { answeredByRound: view.answer.roundNumber };
    const replaced = [...view.earlierAnswers]
      .reverse()
      .find((each) => each.roundNumber !== undefined);
    return replaced === undefined
      ? {}
      : { agentsEarlierAnswer: replaced.answer };
  };

  /**
   * The goal's questions as a briefing lists them, oldest first: answered, open, and the ones
   * the operator dismissed (withdrawn). A dismissed one stays listed so a later round can see
   * it was found moot and not ask it again (round uata review 1, R1-L1).
   */
  const briefingQuestions = (
    goalId: string,
  ): Effect.Effect<readonly BriefingQuestion[], DatabaseError> =>
    Effect.map(plannerQuestions(goalId), (views) =>
      [...views]
        .sort((a, b) => a.number - b.number)
        .map((view) => ({
          questionId: view.questionId,
          number: view.number,
          question: view.question,
          state:
            view.state === "answered"
              ? "answered"
              : view.state === "withdrawn"
                ? "dismissed"
                : "open",
          answer: view.answer?.answer ?? null,
          answeredAt: view.answer?.answeredAt ?? null,
          ...agentsPart(view),
        })),
    );

  /**
   * A main agent asks the operator one question (`ask_operator`). At most
   * {@link PLANNER_QUESTIONS_PER_ROUND} per round; one that duplicates a question already
   * open — or already answered — is refused naming it. Idempotent on the operation id.
   */
  const askOperator = (
    writer: ChannelRoundWriter,
    input: {
      readonly operationId: string;
      readonly question: string;
      readonly suggestedAnswers: readonly string[];
      readonly why: string;
      readonly intentIds: readonly string[];
    },
  ) => {
    const key = `${writer.callerScope}:ask_operator:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const questionId = derivedChannelId(
      "pq",
      writer.callerScope,
      input.operationId,
    );
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        if (prior !== undefined) {
          const asked = yield* inTx(RoundQuestionCount(writer.roundId));
          const row = yield* inTx(QuestionById(questionId));
          return {
            questionId,
            number: Option.isSome(row) ? row.value.number : 0,
            replayed: true,
            askedThisRound: asked.asked,
          };
        }
        const round = yield* checkRound(writer, "ask the operator a question");
        const asked = yield* inTx(RoundQuestionCount(writer.roundId));
        if (asked.asked >= PLANNER_QUESTIONS_PER_ROUND) {
          return yield* new ChannelWriteRefused({
            reason: "question_limit",
            detail: `this round has asked the operator ${String(asked.asked)} question(s), the most one round may (${String(PLANNER_QUESTIONS_PER_ROUND)}). This one was NOT asked. Carry on without it: promote what the record supports, and say in your disposition what you would have asked.`,
          });
        }
        const existing = yield* inTx(QuestionsOfGoal(writer.goalId));
        const wanted = questionKey(input.question);
        const same = existing.find(
          (row) =>
            row.state !== "withdrawn" && questionKey(row.question) === wanted,
        );
        if (same !== undefined) {
          const answers =
            same.state === "answered"
              ? (yield* inTx(AnswersOfGoal(writer.goalId))).filter(
                  (answer) =>
                    answer.question_id === same.id &&
                    answer.reopened_at === null,
                )
              : [];
          return yield* new ChannelWriteRefused({
            reason: "duplicate_question",
            detail:
              same.state === "open"
                ? `question ${same.id} (#${String(same.number)}, asked in round ${String(same.round_number)}) already asks this and is still open: "${same.question}". It was NOT asked again. An open question holds nothing back; carry on without its answer.`
                : `question ${same.id} (#${String(same.number)}) already asked this, and the operator answered: "${answers[0]?.answer ?? "(answer not found)"}". It was NOT asked again: take that answer as settled.`,
          });
        }
        yield* checkIntents(writer.goalId, input.intentIds, "this question");
        const number = (yield* inTx(nextQuestionNumber(writer.goalId))).next;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`INSERT INTO planner_questions (id, goal_id, target_id, number,
              round_id, stage, caller_scope, operation_id, question, suggested_answers,
              why, intent_ids, state, asked_at)
            VALUES (${questionId}, ${writer.goalId}, ${writer.targetId}, ${number},
                    ${writer.roundId}, ${round.stage}, ${writer.callerScope},
                    ${input.operationId}, ${input.question},
                    ${JSON.stringify(input.suggestedAnswers)}, ${input.why},
                    ${JSON.stringify(input.intentIds)}, 'open', ${now})`);
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "ask_operator",
          operationId: input.operationId,
          requestHash,
          result: { questionId, number },
          at: now,
        });
        yield* event({
          kind: "plan.question.asked",
          targetId: writer.targetId,
          callerScope: writer.callerScope,
          intentId: null,
          attemptId: null,
          operation: "ask_operator",
          operationId: input.operationId,
          subjectId: questionId,
          payload: {
            questionId,
            goalId: writer.goalId,
            roundId: writer.roundId,
            roundNumber: round.number,
            number,
            question: input.question,
          },
          recordedAt: now,
        });
        return {
          questionId,
          number,
          replayed: false,
          askedThisRound: asked.asked + 1,
        };
      }),
    );
  };

  /**
   * The goal agent records the answer the operator confirmed (`answer_planner_question`).
   * Only an open question of this goal; idempotent on the operation id.
   */
  const answerQuestion = (
    writer: ChannelGoalWriter,
    input: {
      readonly operationId: string;
      readonly questionId: string;
      readonly answer: string;
    },
  ) => {
    const key = `${writer.callerScope}:answer_planner_question:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const answerId = derivedChannelId(
      "pqa",
      writer.callerScope,
      input.operationId,
    );
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        const found = yield* inTx(QuestionById(input.questionId));
        if (prior !== undefined) {
          /*
           * A retry answers with what is true **now** (fix 1, M3): the answer this operation
           * recorded must still be the question's current one. After a Reopen it is an
           * earlier answer, and reporting "answered" would claim a write that is no longer
           * the record's — so the retry is refused and asks for a new operation id.
           */
          const recorded = yield* inTx(AnswerById(answerId));
          const current =
            Option.isSome(found) &&
            found.value.state === "answered" &&
            Option.isSome(recorded) &&
            recorded.value.reopened_at === null;
          if (!current || Option.isNone(found)) {
            // Worded from the question's state now (slice 4b L5): reopened and still open,
            // or reopened and answered again under another operation.
            const label = Option.isSome(found)
              ? `#${String(found.value.number)}`
              : input.questionId;
            return yield* new ChannelWriteRefused({
              reason: "conflict",
              detail:
                Option.isSome(found) && found.value.state === "answered"
                  ? `this operation_id recorded an earlier answer to planner question ${label}: the operator reopened it since and it has been answered again, so that later answer is the question's now and nothing was recorded. Do not record this answer again unless the operator asks for a change, and then with a NEW operation_id.`
                  : `this operation_id recorded an answer that is no longer the question's: the operator reopened planner question ${label} since, so it is open again and nothing was recorded now. Confirm the answer with the operator again, then call answer_planner_question with a NEW operation_id.`,
            });
          }
          return {
            questionId: input.questionId,
            number: found.value.number,
            replayed: true,
          };
        }
        const goal = yield* checkGoal(writer, "record an answer");
        if (Option.isNone(found) || found.value.goal_id !== writer.goalId) {
          return yield* new ChannelWriteRefused({
            reason: "unknown_question",
            detail: `this goal has no planner question ${input.questionId}; nothing was recorded. The question id is in the message you were sent when the operator clicked Answer.`,
          });
        }
        const question = found.value;
        // What an agent answered, or put away, for the operator in YOLO mode is still theirs
        // to answer (round yolo1): the agent's answer becomes an earlier one.
        const agents =
          question.state === "open"
            ? undefined
            : yield* agentsOwn(question.id, question.state);
        if (question.state !== "open" && agents === undefined) {
          return yield* new ChannelWriteRefused({
            reason: "question_not_open",
            detail:
              question.state === "withdrawn"
                ? `the operator dismissed planner question #${String(question.number)}, so it is no longer asked and no answer was recorded. Tell them; there is nothing to record.`
                : `planner question #${String(question.number)} is ${question.state}, so no answer was recorded. The operator can Reopen it on Overview if the answer has changed.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`UPDATE planner_question_answers SET reopened_at = ${now}
            WHERE question_id = ${question.id} AND reopened_at IS NULL`);
        yield* inTx(sql`INSERT INTO planner_question_answers (id, question_id, answer,
              caller_scope, operation_id, harness_session_id, answered_at, reopened_at)
            VALUES (${answerId}, ${question.id}, ${input.answer}, ${writer.callerScope},
                    ${input.operationId}, ${goal.harnessSessionId}, ${now}, NULL)`);
        yield* inTx(
          sql`UPDATE planner_questions SET state = 'answered' WHERE id = ${question.id}`,
        );
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "answer_planner_question",
          operationId: input.operationId,
          requestHash,
          result: { questionId: question.id },
          at: now,
        });
        yield* event({
          kind: "plan.question.answered",
          targetId: writer.targetId,
          callerScope: writer.callerScope,
          intentId: null,
          attemptId: null,
          operation: "answer_planner_question",
          operationId: input.operationId,
          subjectId: question.id,
          payload: {
            questionId: question.id,
            goalId: writer.goalId,
            number: question.number,
            question: question.question,
            answer: input.answer,
          },
          recordedAt: now,
        });
        return {
          questionId: question.id,
          number: question.number,
          replayed: false,
          ...(agents === undefined ? {} : { replaced: agents }),
        };
      }),
    );
  };

  /**
   * What an agent of a round did with a question for the operator, where that still stands:
   * its answer, or that it was put away. `undefined` when the operator settled it.
   */
  const agentsOwn = (questionId: string, state: "answered" | "withdrawn") =>
    inTx(
      sql<{ answer: string | null }>`SELECT answer FROM waiting_decisions
          WHERE subject_id = ${questionId} AND kind = 'planner_question'
            AND decision = ${state === "answered" ? "answer" : "decline"}
            AND replaced_at IS NULL AND overruled_at IS NULL
          ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
    ).pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? undefined : { answer: rows[0].answer },
      ),
    );

  /**
   * A round's agent answers a question for the operator, in YOLO mode (round yolo1), or
   * answers it anew: an earlier answer of an agent's stays as one. In the transaction of
   * `decideWaiting`, which has checked the round and that the question is the agents' to
   * decide.
   */
  const answerForOperator = (
    by: {
      readonly targetId: string;
      readonly goalId: string;
      readonly callerScope: string;
      readonly roundId: string;
      readonly agent: "main" | "fallback";
    },
    input: {
      readonly operationId: string;
      readonly questionId: string;
      readonly answer: string;
    },
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* inTx(sql`UPDATE planner_question_answers SET reopened_at = ${now}
          WHERE question_id = ${input.questionId} AND reopened_at IS NULL`);
      yield* inTx(sql`INSERT INTO planner_question_answers (id, question_id, answer,
            caller_scope, operation_id, harness_session_id, answered_at, reopened_at,
            agent, round_id)
          VALUES (${derivedChannelId("pqa", by.callerScope, input.operationId)},
                  ${input.questionId}, ${input.answer}, ${by.callerScope},
                  ${input.operationId}, NULL, ${now}, NULL, ${by.agent}, ${by.roundId})`);
      const question = (yield* inTx(
        sql<{
          number: number;
          question: string;
        }>`UPDATE planner_questions SET state = 'answered'
            WHERE id = ${input.questionId} RETURNING number, question`,
      ))[0];
      yield* event({
        kind: "plan.question.answered",
        targetId: by.targetId,
        callerScope: by.callerScope,
        intentId: null,
        attemptId: null,
        operation: "decide_waiting",
        operationId: input.operationId,
        subjectId: input.questionId,
        payload: {
          questionId: input.questionId,
          goalId: by.goalId,
          number: question?.number ?? 0,
          question: question?.question ?? "",
          answer: input.answer,
          roundId: by.roundId,
        },
        recordedAt: now,
      });
    });

  /**
   * Reopen on Overview: an answered question is open again, and its answer is kept as an
   * earlier one. The operator's act, so it is a host write with the operator's scope.
   */
  const reopenQuestion = (input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly questionId: string;
    readonly callerScope: string;
  }) =>
    transaction(
      Effect.gen(function* () {
        const found = yield* inTx(QuestionById(input.questionId));
        if (Option.isNone(found) || found.value.goal_id !== input.goalId) {
          return yield* new ChannelWriteRefused({
            reason: "unknown_question",
            detail: `goal ${input.goalId} has no planner question ${input.questionId}`,
          });
        }
        const question = found.value;
        if (question.state !== "answered") {
          return yield* new ChannelWriteRefused({
            reason: "question_not_open",
            detail: `planner question #${String(question.number)} is ${question.state}; only an answered question can be reopened`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`UPDATE planner_question_answers SET reopened_at = ${now}
            WHERE question_id = ${question.id} AND reopened_at IS NULL`);
        yield* inTx(
          sql`UPDATE planner_questions SET state = 'open' WHERE id = ${question.id}`,
        );
        yield* event({
          kind: "plan.question.reopened",
          targetId: input.targetId,
          callerScope: input.callerScope,
          intentId: null,
          attemptId: null,
          operation: "reopen_planner_question",
          operationId: null,
          subjectId: question.id,
          payload: {
            questionId: question.id,
            goalId: input.goalId,
            number: question.number,
            question: question.question,
          },
          recordedAt: now,
        });
        return question.number;
      }),
    );

  /**
   * Dismiss on Overview (round uata, UAT item 4): an open question that became moot is
   * `withdrawn` — the state 0009 kept for this. It leaves the open count and Needs your
   * attention, a later briefing no longer lists it, and the planner may ask it again
   * (`askOperator`'s duplicate check passes a withdrawn one). The operator's act, so a host
   * write with the operator's scope. Allowed on an ended goal too: nothing is answered
   * under one, and putting its leftover question away is the only thing left to do with it.
   *
   * Only an open question: an answered one is reopened first, which is the operator saying
   * the answer no longer holds.
   */
  const dismissQuestion = (input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly questionId: string;
    readonly callerScope: string;
    /** A fallback that puts away what its main agent answered (round yolo1). */
    readonly answered?: true | undefined;
  }) =>
    transaction(
      Effect.gen(function* () {
        const found = yield* inTx(QuestionById(input.questionId));
        if (Option.isNone(found) || found.value.goal_id !== input.goalId) {
          return yield* new ChannelWriteRefused({
            reason: "unknown_question",
            detail: `goal ${input.goalId} has no planner question ${input.questionId}`,
          });
        }
        const question = found.value;
        if (
          question.state !== "open" &&
          !(input.answered === true && question.state === "answered")
        ) {
          return yield* new ChannelWriteRefused({
            reason: "question_not_open",
            detail: `planner question #${String(question.number)} is ${question.state === "withdrawn" ? "already dismissed" : question.state}; only an open question can be dismissed`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        if (input.answered === true)
          yield* inTx(sql`UPDATE planner_question_answers SET reopened_at = ${now}
              WHERE question_id = ${question.id} AND reopened_at IS NULL`);
        yield* inTx(
          sql`UPDATE planner_questions SET state = 'withdrawn' WHERE id = ${question.id}`,
        );
        yield* event({
          kind: "plan.question.dismissed",
          targetId: input.targetId,
          callerScope: input.callerScope,
          intentId: null,
          attemptId: null,
          operation: "dismiss_planner_question",
          operationId: null,
          subjectId: question.id,
          payload: {
            questionId: question.id,
            goalId: input.goalId,
            number: question.number,
            question: question.question,
          },
          recordedAt: now,
        });
        return question.number;
      }),
    );

  /* ── Planner notes ─────────────────────────────────────────────────────── */

  const noteSelect = `SELECT n.id AS id, n.goal_id AS goal_id, n.number AS number,
        n.text AS text, n.intent_ids AS intent_ids,
        n.harness_session_id AS harness_session_id, n.sent_at AS sent_at,
        n.state AS state, n.outcome_reason AS outcome_reason,
        n.resolved_intent_ids AS resolved_intent_ids,
        n.resolved_round_id AS resolved_round_id,
        CASE WHEN r.id IS NULL THEN NULL ELSE ${ROUND_NUMBER("r")} END
          AS resolved_round_number,
        n.resolved_at AS resolved_at
      FROM planner_notes AS n
      LEFT JOIN planner_rounds AS r ON r.id = n.resolved_round_id`;

  const NotesOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: NoteRow,
    execute: (goalId) =>
      sql`${sql.literal(noteSelect)} WHERE n.goal_id = ${goalId} ORDER BY n.number`,
  });

  const NoteById = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: NoteRow,
    execute: (noteId) => sql`${sql.literal(noteSelect)} WHERE n.id = ${noteId}`,
  });

  const ResolutionsOf = SqlSchema.findAll({
    Request: Schema.Struct({ noteId: Schema.String, mainScope: Schema.String }),
    Result: Schema.Struct({
      by_main: Schema.Int,
      payload: Schema.fromJsonString(
        Schema.Struct({
          outcome: Schema.String,
          reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
    execute: ({ noteId, mainScope }) =>
      sql`SELECT caller_scope = ${mainScope} AS by_main, payload
            FROM events
           WHERE kind = 'plan.note.resolved' AND subject_id = ${noteId}
           ORDER BY sequence`,
  });

  const NoteRoundsOfGoal = SqlSchema.findAll({
    Request: Schema.String,
    Result: NoteRoundRow,
    execute: (goalId) =>
      sql`SELECT rn.note_id AS note_id, rn.round_id AS round_id,
                 ${sql.literal(ROUND_NUMBER("r"))} AS round_number
            FROM round_notes AS rn
            JOIN planner_rounds AS r ON r.id = rn.round_id
           WHERE r.goal_id = ${goalId}
           ORDER BY r.started_at, r.id`,
  });

  const RunningRoundOf = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String, number: Schema.Int }),
    execute: (goalId) =>
      sql`SELECT r.id AS id, ${sql.literal(ROUND_NUMBER("r"))} AS number
            FROM planner_rounds AS r
           WHERE r.goal_id = ${goalId} AND r.status = 'running' LIMIT 1`,
  });

  const noteView = (
    row: typeof NoteRow.Type,
    rounds: readonly (typeof NoteRoundRow.Type)[],
  ): PlannerNoteView => ({
    noteId: row.id,
    goalId: row.goal_id,
    number: row.number,
    text: row.text,
    intentIds: decodeList(row.intent_ids),
    harnessSessionId: row.harness_session_id,
    chatTitle: null,
    sentAt: row.sent_at,
    state: row.state,
    resolution:
      row.state === "waiting" ||
      row.state === "goal_ended" ||
      row.resolved_round_id === null ||
      row.resolved_at === null
        ? null
        : {
            outcome: row.state,
            reason: row.outcome_reason ?? "",
            intentIds: decodeList(row.resolved_intent_ids),
            roundId: row.resolved_round_id,
            roundNumber: row.resolved_round_number ?? 0,
            resolvedAt: row.resolved_at,
          },
    rounds: rounds
      .filter((round) => round.note_id === row.id)
      .map((round) => ({
        roundId: round.round_id,
        roundNumber: round.round_number,
      })),
  });

  /** One goal's planner notes, newest first. */
  const plannerNotes = (
    goalId: string,
  ): Effect.Effect<readonly PlannerNoteView[], DatabaseError> =>
    Effect.gen(function* () {
      const rows = yield* query(NotesOfGoal(goalId));
      const rounds = yield* query(NoteRoundsOfGoal(goalId));
      return rows
        .map((row) => noteView(row, rounds))
        .sort((a, b) => b.number - a.number);
    });

  /** The notes waiting to be resolved, oldest first: what a briefing lists. */
  const waitingNotes = (
    goalId: string,
  ): Effect.Effect<readonly WaitingNote[], DatabaseError> =>
    Effect.map(query(NotesOfGoal(goalId)), (rows) =>
      rows
        .filter((row) => row.state === "waiting")
        .map((row) => ({
          noteId: row.id,
          number: row.number,
          text: row.text,
          harnessSessionId: row.harness_session_id,
          sentAt: row.sent_at,
        })),
    );

  /**
   * The goal agent sends the planner a note (`send_planner_note`). Written as `waiting`;
   * idempotent on the operation id. Says which round is running, if any: the note waits for
   * the one after it.
   */
  const sendNote = (
    writer: ChannelGoalWriter,
    input: {
      readonly operationId: string;
      readonly text: string;
      readonly intentIds: readonly string[];
    },
  ) => {
    const key = `${writer.callerScope}:send_planner_note:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const noteId = derivedChannelId(
      "pn",
      writer.callerScope,
      input.operationId,
    );
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        const running = yield* inTx(RunningRoundOf(writer.goalId));
        const runningRound = Option.isSome(running)
          ? { roundId: running.value.id, number: running.value.number }
          : null;
        if (prior !== undefined) {
          const row = yield* inTx(NoteById(noteId));
          return {
            noteId,
            number: Option.isSome(row) ? row.value.number : 0,
            state: Option.isSome(row) ? row.value.state : ("waiting" as const),
            replayed: true,
            runningRound,
          };
        }
        const goal = yield* checkGoal(writer, "send the planner a note");
        yield* checkIntents(writer.goalId, input.intentIds, "this note");
        const number = (yield* inTx(nextNoteNumber(writer.goalId))).next;
        const now = yield* Clock.currentTimeMillis;
        yield* inTx(sql`INSERT INTO planner_notes (id, goal_id, target_id, number,
              caller_scope, operation_id, text, intent_ids, harness_session_id, sent_at,
              state)
            VALUES (${noteId}, ${writer.goalId}, ${writer.targetId}, ${number},
                    ${writer.callerScope}, ${input.operationId}, ${input.text},
                    ${JSON.stringify(input.intentIds)}, ${goal.harnessSessionId}, ${now},
                    'waiting')`);
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "send_planner_note",
          operationId: input.operationId,
          requestHash,
          result: { noteId, number },
          at: now,
        });
        yield* event({
          kind: "plan.note.sent",
          targetId: writer.targetId,
          callerScope: writer.callerScope,
          intentId: null,
          attemptId: null,
          operation: "send_planner_note",
          operationId: input.operationId,
          subjectId: noteId,
          payload: {
            noteId,
            goalId: writer.goalId,
            number,
            text: input.text,
            runningRoundNumber: runningRound?.number ?? null,
          },
          recordedAt: now,
        });
        return {
          noteId,
          number,
          state: "waiting" as const,
          replayed: false,
          runningRound,
        };
      }),
    );
  };

  /**
   * Inside `openRound`'s transaction: the round takes its notes. `noteIds` is the set its
   * briefing listed; a note among them that is no longer waiting is skipped. `undefined`
   * takes every note waiting now (a caller that built no briefing).
   */
  const takeNotes = (
    roundId: string,
    goalId: string,
    noteIds: readonly string[] | undefined,
  ) =>
    Effect.gen(function* () {
      const waiting = (yield* inTx(NotesOfGoal(goalId))).filter(
        (row) => row.state === "waiting",
      );
      const taken = waiting.filter(
        (row) => noteIds === undefined || noteIds.includes(row.id),
      );
      for (const row of taken) {
        yield* inTx(
          sql`INSERT INTO round_notes (round_id, note_id) VALUES (${roundId}, ${row.id})`,
        );
      }
      return taken.map((row) => row.id);
    });

  const RoundNoteRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      note_id: Schema.String,
      number: Schema.Int,
      text: Schema.String,
      state: NoteStateColumn,
      resolved_round_id: Schema.NullOr(Schema.String),
    }),
    execute: (roundId) =>
      sql`SELECT n.id AS note_id, n.number AS number, n.text AS text, n.state AS state,
                 n.resolved_round_id AS resolved_round_id
            FROM round_notes AS rn JOIN planner_notes AS n ON n.id = rn.note_id
           WHERE rn.round_id = ${roundId}
           ORDER BY n.number`,
  });

  /** {@link RoundNoteRows} over a page of rounds (goal port G2, G1 review L4). */
  const RoundNoteRowsFor = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      round_id: Schema.String,
      note_id: Schema.String,
      number: Schema.Int,
      state: NoteStateColumn,
      resolved_round_id: Schema.NullOr(Schema.String),
    }),
    execute: (roundIds) =>
      sql`SELECT rn.round_id AS round_id, n.id AS note_id, n.number AS number,
                 n.state AS state, n.resolved_round_id AS resolved_round_id
            FROM round_notes AS rn JOIN planner_notes AS n ON n.id = rn.note_id
           WHERE rn.round_id IN ${sql.in(roundIds)}
           ORDER BY n.number`,
  });

  /** The notes a round took that are still waiting: what blocks its disposition. */
  const unresolvedRoundNotes = (roundId: string) =>
    Effect.map(inTx(RoundNoteRows(roundId)), (rows) =>
      rows
        .filter((row) => row.state === "waiting")
        .map((row) => ({
          noteId: row.note_id,
          number: row.number,
          text: row.text,
        })),
    );

  /** The notes each round took, for the Planner tab's header. */
  const roundNotes = (
    roundId: string,
  ): Effect.Effect<readonly RoundNoteView[], DatabaseError> =>
    Effect.map(query(RoundNoteRows(roundId)), (rows) =>
      rows.map((row) => ({
        noteId: row.note_id,
        number: row.number,
        state: row.state,
        resolvedHere: row.resolved_round_id === roundId,
      })),
    );

  /** {@link roundNotes} for a page of rounds, by round id, in one statement (goal port G2). */
  const roundNotesFor = (
    roundIds: readonly string[],
  ): Effect.Effect<
    ReadonlyMap<string, readonly RoundNoteView[]>,
    DatabaseError
  > =>
    roundIds.length === 0
      ? Effect.succeed(new Map())
      : Effect.map(query(RoundNoteRowsFor(roundIds)), (rows) => {
          const byRound = new Map<string, RoundNoteView[]>();
          for (const row of rows) {
            const list = byRound.get(row.round_id) ?? [];
            list.push({
              noteId: row.note_id,
              number: row.number,
              state: row.state,
              resolvedHere: row.resolved_round_id === row.round_id,
            });
            byRound.set(row.round_id, list);
          }
          return byRound;
        });

  const InRound = SqlSchema.findOneOption({
    Request: Schema.Struct({ roundId: Schema.String, noteId: Schema.String }),
    Result: Schema.Struct({ note_id: Schema.String }),
    execute: (key) =>
      sql`SELECT note_id FROM round_notes
           WHERE round_id = ${key.roundId} AND note_id = ${key.noteId}`,
  });

  /**
   * How the main agent of the writer's round resolved a note, or `undefined`: not it did,
   * but the butler, or the fallback already decided it again.
   */
  const mainAgentsResolution = (writer: ChannelRoundWriter, noteId: string) =>
    Effect.map(
      inTx(
        ResolutionsOf({
          noteId,
          mainScope: `${writer.targetId}/round/${writer.roundId}`,
        }),
      ),
      (rows): { outcome: string; reason: string } | undefined => {
        const last = rows.at(-1);
        return last === undefined || last.by_main === 0
          ? undefined
          : {
              outcome: last.payload.outcome,
              reason: last.payload.reason ?? "no reason given",
            };
      },
    );

  /**
   * A round resolves one note it took (`resolve_planner_note`): `adopted` naming intents of
   * this goal, or `declined` with a reason. Idempotent on the operation id.
   *
   * `by` is who calls: the round's butler, or its main agent. **In a round whose butler did
   * not finish the main agent resolves no note** (surface tree ST3b-2, O1): it has no steer
   * and no stop, and told in words to leave a note it could not carry out, a model still
   * declined one — which ended the note, so the next round's butler never saw it. Refused
   * here, the note stays `waiting` whatever the main agent decides. A note that only asks
   * for a direction waits that one round too.
   */
  const resolveNote = (
    writer: ChannelRoundWriter,
    input: {
      readonly operationId: string;
      readonly noteId: string;
      readonly outcome: "adopted" | "declined";
      readonly reason: string;
      readonly intentIds: readonly string[];
    },
    by: "main" | "butler" = "main",
  ) => {
    const key = `${writer.callerScope}:resolve_planner_note:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        if (prior !== undefined) {
          // The note's state as the row holds it now, never the one asked for (fix 1, M3).
          const left = yield* unresolvedRoundNotes(writer.roundId);
          const row = yield* inTx(NoteById(input.noteId));
          if (
            Option.isNone(row) ||
            row.value.state === "waiting" ||
            row.value.state === "goal_ended"
          ) {
            return yield* new ChannelWriteRefused({
              reason: "conflict",
              detail: `this operation_id's resolution of ${input.noteId} is not what the record holds now, so nothing is reported as resolved. Resolve the note again with a NEW operation_id.`,
            });
          }
          return {
            noteId: input.noteId,
            number: row.value.number,
            // What was asked: the butler's `adopted` is stored `done` (ST3c, item 17).
            outcome:
              row.value.state === "done"
                ? ("adopted" as const)
                : row.value.state,
            replayed: true,
            unresolved: left,
          };
        }
        const round = yield* checkRound(writer, "resolve a note");
        if (
          by === "main" &&
          butlerDidNotFinish(yield* deps.roundStages(writer.roundId))
        ) {
          return yield* new ChannelWriteRefused({
            reason: "butler_unfinished",
            detail: `nothing was resolved: this round's butler did not finish, so no note is resolved in this round. ${input.noteId} stays waiting and the next round's butler is handed it, as it is every note of this round. Do not call resolve_planner_note again in this round; record_round_disposition is not refused over these notes.`,
          });
        }
        const found = yield* inTx(NoteById(input.noteId));
        if (Option.isNone(found) || found.value.goal_id !== writer.goalId) {
          return yield* new ChannelWriteRefused({
            reason: "unknown_note",
            detail: `${input.noteId} is not a note of the goal you are planning, so nothing was resolved. The notes this round must resolve are the ones your briefing lists under "Notes from the operator", each with its note_id.`,
          });
        }
        const note = found.value;
        // What a refusal shaped may be decided again (round fallback1): the round's fallback,
        // on a note its main agent resolved in this round, once and with a reason.
        const first =
          writer.fallback === true && note.state !== "waiting"
            ? yield* mainAgentsResolution(writer, note.id)
            : undefined;
        if (first !== undefined && input.reason.trim() === "") {
          return yield* new ChannelWriteRefused({
            reason: "invalid",
            detail: `the main agent already ${note.state} note #${String(note.number)}. Changing that needs a reason the operator can read. Nothing was changed.`,
          });
        }
        if (note.state !== "waiting" && first === undefined) {
          return yield* new ChannelWriteRefused({
            reason: "note_resolved",
            detail: `note #${String(note.number)} was already ${note.state}${note.resolved_round_number === null ? "" : ` in round ${String(note.resolved_round_number)}`}; a note is resolved once, so nothing was changed.`,
          });
        }
        const inRound = yield* inTx(
          InRound({ roundId: writer.roundId, noteId: note.id }),
        );
        if (Option.isNone(inRound)) {
          return yield* new ChannelWriteRefused({
            reason: "note_not_in_round",
            detail: `note #${String(note.number)} is not in this round's set of notes, which was fixed when the round opened, so it is not this round's to resolve: it waits for the next round, which will list it. Resolve only the notes your briefing lists.`,
          });
        }
        if (input.outcome === "adopted" && input.intentIds.length === 0) {
          return yield* new ChannelWriteRefused({
            reason: "invalid",
            detail: `adopting note #${String(note.number)} must name at least one intent of this goal it became — one you promoted this round, or one already under the goal. Nothing was resolved. If no intent carries it, decline it and say why.`,
          });
        }
        if (input.outcome === "declined" && input.reason.trim() === "") {
          return yield* new ChannelWriteRefused({
            reason: "invalid",
            detail: `declining note #${String(note.number)} needs a reason the operator can read. Nothing was resolved.`,
          });
        }
        yield* checkIntents(
          writer.goalId,
          input.intentIds,
          `note #${String(note.number)}'s resolution`,
        );
        const now = yield* Clock.currentTimeMillis;
        // Who acted, in the record (ST3c, item 17): a note the butler carried out is `done`,
        // never the main agent's `adopted`.
        const stored =
          by === "butler" && input.outcome === "adopted"
            ? "done"
            : input.outcome;
        const reason =
          first === undefined
            ? input.reason
            : `${input.reason}\n(Decided again by the fallback main agent. The main agent had ${first.outcome} it: ${first.reason})`;
        yield* inTx(sql`UPDATE planner_notes
            SET state = ${stored}, outcome_reason = ${reason},
                resolved_intent_ids = ${JSON.stringify(
                  input.outcome === "adopted" ? input.intentIds : [],
                )},
                resolved_round_id = ${writer.roundId}, resolved_at = ${now}
          WHERE id = ${note.id} AND state = ${note.state}`);
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "resolve_planner_note",
          operationId: input.operationId,
          requestHash,
          result: { noteId: note.id, outcome: input.outcome },
          at: now,
        });
        yield* event({
          kind: "plan.note.resolved",
          targetId: writer.targetId,
          callerScope: writer.callerScope,
          intentId: null,
          attemptId: null,
          operation: "resolve_planner_note",
          operationId: input.operationId,
          subjectId: note.id,
          payload: {
            noteId: note.id,
            goalId: writer.goalId,
            number: note.number,
            outcome: stored,
            by,
            reason: input.reason,
            ...(first === undefined ? {} : { replaces: first }),
            intentIds: input.outcome === "adopted" ? input.intentIds : [],
            roundId: writer.roundId,
            roundNumber: round.number,
          },
          recordedAt: now,
        });
        return {
          noteId: note.id,
          number: note.number,
          outcome: input.outcome,
          replayed: false,
          unresolved: yield* unresolvedRoundNotes(writer.roundId),
        };
      }),
    );
  };

  return {
    plannerQuestions,
    briefingQuestions,
    askOperator,
    answerQuestion,
    answerForOperator,
    reopenQuestion,
    dismissQuestion,
    plannerNotes,
    waitingNotes,
    sendNote,
    takeNotes,
    unresolvedRoundNotes,
    roundNotes,
    roundNotesFor,
    resolveNote,
  };
});

export type PlannerChannelOperations = Effect.Success<
  ReturnType<typeof makePlannerChannelOperations>
>;
