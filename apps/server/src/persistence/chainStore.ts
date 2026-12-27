/**
 * The planner chain's own rows (goal-loop slice 4a): a round's stages, the drafts its
 * challengers save and the suggestions they append. Merged into the target's
 * `ObservationStore` as the other `*Store.ts` modules are.
 *
 * ## A round's chain is fixed when it opens
 *
 * {@link insertStages} writes one `round_stages` row per chain row inside `openRound`'s
 * transaction, from the settings the round snapshots onto `planner_rounds.chain`. A settings
 * change saved while the round runs therefore applies from the next round, and the Planner
 * tab can show every stage — waiting ones included — from the rows alone.
 *
 * ## Authority for a challenger's writes
 *
 * Two fences, both checked inside the write transaction:
 *
 * - the **round's**: it is still `running`, and its `write_fence` is the one the stage's
 *   credential was minted against (a stopped or superseded round refuses every write);
 * - the **stage's**: the caller's stage row is still `running`. A stage that ended — done,
 *   skipped or interrupted — has its credential revoked by the supervisor as well, so this
 *   is the durable half of that revocation rather than the only one.
 *
 * Drafts are bounded per stage by the round's "Intents per round" (`chain.intentsPerRound`).
 * Text output is never parsed: a draft exists because `save_draft` wrote it.
 */
import {
  ChainAgent,
  ModelPill,
  WorkerChoice,
  butlerPillFor,
  type GoalSettings,
  type SafetyStop,
  type StageCheck,
  type StageKind,
  type StageStatus,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import {
  HeldEndJson,
  SafetyStopsJson,
  StageCheckJson,
  encodeSafetyStops,
  type HeldEnd,
} from "./roundFallback";
import { DatabaseError, asDatabaseError } from "./sql";

/* ── The settings a round runs under ─────────────────────────────────────── */

/**
 * The part of a goal's settings a round snapshots when it opens: the chain and the three
 * planner numbers, plus the default worker an intent falls back to. Stored as JSON on
 * `planner_rounds.chain`.
 */
export const RoundChain = Schema.Struct({
  plannerChain: Schema.Array(ChainAgent),
  intentsPerRound: Schema.Finite,
  requireApproval: Schema.Boolean,
  endAsNotMetAfter: Schema.Finite,
  defaultWorker: WorkerChoice,
  /**
   * The butler the round would run (surface tree ST3b-1): its definition, and the pill it
   * runs on **as resolved when the round opened** — its own, or the main agent's when the
   * goal's butler row names none ({@link butlerPillFor}). Absent on a round opened before
   * the butler existed, which has no butler stage.
   */
  butler: Schema.optionalKey(WorkerChoice),
  /**
   * What the round's fallback main agent runs on (round fallback1), as the goal names it.
   * It runs the main agent's definition, so a pill is all it needs. Absent: none.
   */
  fallbackMain: Schema.optionalKey(ModelPill),
  /**
   * The agent that says whether the main agent was refused, as the goal names it: present
   * exactly where {@link fallbackMain} is. Its pill is resolved as the round opens.
   */
  mainEvaluator: Schema.optionalKey(WorkerChoice),
  /**
   * The goal was in YOLO mode when the round opened (round yolo1): its agents decide what
   * waits, for as long as YOLO stays on. Absent: it was not, and turning YOLO on does not
   * reach a round that runs.
   */
  yolo: Schema.optionalKey(Schema.Literal(true)),
});
export type RoundChain = typeof RoundChain.Type;

export const roundChainOf = (settings: GoalSettings): RoundChain => ({
  plannerChain: settings.plannerChain,
  intentsPerRound: settings.intentsPerRound,
  requireApproval: settings.requireApproval,
  endAsNotMetAfter: settings.endAsNotMetAfter,
  defaultWorker: settings.defaultWorker,
  butler: {
    definitionId: settings.butler.definitionId,
    pill: butlerPillFor(settings),
  },
  ...(settings.fallbackMain === null
    ? {}
    : {
        fallbackMain: settings.fallbackMain,
        mainEvaluator: settings.mainEvaluator,
      }),
});

/** One stage after the main agent's, in a round whose goal names a fallback. */
export interface AfterMainStage {
  readonly stage: number;
  readonly kind: "evaluator" | "fallback";
  readonly agent: WorkerChoice;
}

/**
 * The stages after the main agent's where the goal names a fallback (round fallback1): an
 * evaluator, the fallback on the main agent's definition, and an evaluator for it. Last, so
 * every stage before them keeps its number.
 */
export const fallbackStages = (
  chain: RoundChain,
): readonly AfterMainStage[] => {
  const main = chain.plannerChain.at(-1);
  const { fallbackMain, mainEvaluator } = chain;
  if (
    main === undefined ||
    fallbackMain === undefined ||
    mainEvaluator === undefined
  )
    return [];
  const first = chain.plannerChain.length + 1;
  return [
    { stage: first, kind: "evaluator", agent: mainEvaluator },
    {
      stage: first + 1,
      kind: "fallback",
      agent: { definitionId: main.definitionId, pill: fallbackMain },
    },
    { stage: first + 2, kind: "evaluator", agent: mainEvaluator },
  ];
};

/** The butler's stage number: before the chain, whose stages count from 1. */
export const BUTLER_STAGE = 0;

export const RoundChainJson = Schema.fromJsonString(RoundChain);
export const encodeRoundChain = Schema.encodeSync(RoundChainJson);
export const decodeRoundChain = Schema.decodeUnknownOption(RoundChainJson);

/* ── The refusal ─────────────────────────────────────────────────────────── */

/**
 * A chain write the store would not make. `reason` is what a tool maps to its own refusal:
 *
 * - `unauthorized` — the caller is not this round's, or not this stage's;
 * - `stale` — the round or the stage is no longer running, or the round was superseded;
 * - `invalid` — the draft named does not exist in this round, or is the caller's own;
 * - `limit` — the stage has saved as many drafts as the round allows;
 * - `conflict` — an operation id reused with different input.
 * - `unknown_draft`, `draft_used`, `own_draft` — the draft named is not this round's, was
 *   already promoted or closed, or is the caller's own (fix 1, L5: one code per rule);
 * - `worker_stage` — a worker stage that did not draft or change the intent;
 * - `citation` — a closed draft cites no attempt, or one outside the goal;
 * - `worker_skills` — an intent names a worker skill the target does not offer (findings F3);
 * - `unknown_intent`, `not_waiting`, `operators_intent` — `set_intent_order` and
 *   `withdraw_intent` (round intentorder): an id that is no intent of the goal, an intent
 *   that does not wait to start, and one the operator put there.
 */
export class ChainWriteRefused extends Schema.TaggedError<ChainWriteRefused>()(
  "ChainWriteRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "stale",
      "invalid",
      "limit",
      "conflict",
      "unknown_draft",
      "draft_used",
      "own_draft",
      "worker_stage",
      "citation",
      "worker_skills",
      "unknown_intent",
      "not_waiting",
      "operators_intent",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/* ── What is stored ──────────────────────────────────────────────────────── */

export interface StoredStage {
  readonly roundId: string;
  readonly stage: number;
  readonly kind: StageKind;
  readonly definitionId: string;
  readonly brief: string;
  readonly requested: ModelPill;
  readonly status: StageStatus;
  readonly failure: string | null;
  readonly harnessSessionId: string | null;
  readonly ran: {
    readonly instanceId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly thinking: string | null;
  } | null;
  readonly messageChars: number | null;
  readonly givenDrafts: number;
  readonly givenSuggestions: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  /** Its answers a safety filter stopped, oldest first (migration 0067). */
  readonly safetyStops: readonly SafetyStop[];
  /** The end it recorded, in a round that holds it until the agent was looked at. */
  readonly recordedEnd: HeldEnd | null;
  /** What was found of its run, or null for one nobody looked at. */
  readonly check: StageCheck | null;
}

export interface StoredSuggestion {
  readonly suggestionId: string;
  readonly draftId: string;
  readonly stage: number;
  readonly text: string;
  readonly createdAt: number;
}

export interface StoredDraft {
  readonly draftId: string;
  readonly roundId: string;
  readonly goalId: string;
  readonly stage: number;
  readonly thesis: string;
  readonly conditions: string;
  readonly requests: string;
  readonly whyNew: string;
  /**
   * Saved as a side-quest (findings loop F8b fix 1, migration 0050): why it is outside the
   * goal's objective and worth testing. Absent for any other draft. Promoted, it is proposed.
   */
  readonly sideQuestWhy?: string;
  readonly createdAt: number;
  readonly intentId: string | null;
  readonly suggestions: readonly StoredSuggestion[];
}

const StageRow = Schema.Struct({
  round_id: Schema.String,
  stage: Schema.Int,
  kind: Schema.Literals([
    "butler",
    "challenger",
    "main",
    "evaluator",
    "fallback",
  ] as const satisfies readonly StageKind[]),
  definition_id: Schema.String,
  brief: Schema.String,
  pill_harness: Schema.NullOr(Schema.String),
  pill_model: Schema.NullOr(Schema.String),
  pill_thinking: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    "waiting",
    "running",
    "done",
    "skipped",
    "interrupted",
    "not_run",
  ] as const satisfies readonly StageStatus[]),
  failure: Schema.NullOr(Schema.String),
  harness_session_id: Schema.NullOr(Schema.String),
  harness_instance_id: Schema.NullOr(Schema.String),
  provider_id: Schema.NullOr(Schema.String),
  model_id: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  message_chars: Schema.NullOr(Schema.Int),
  given_drafts: Schema.Int,
  given_suggestions: Schema.Int,
  started_at: Schema.NullOr(Schema.Finite),
  ended_at: Schema.NullOr(Schema.Finite),
  safety_stops: SafetyStopsJson,
  recorded_end: Schema.NullOr(HeldEndJson),
  checked: Schema.NullOr(StageCheckJson),
});

const stageOf = (row: typeof StageRow.Type): StoredStage => ({
  roundId: row.round_id,
  stage: row.stage,
  kind: row.kind,
  definitionId: row.definition_id,
  brief: row.brief,
  requested: {
    harness: row.pill_harness,
    model: row.pill_model,
    thinking: row.pill_thinking,
  },
  status: row.status,
  failure: row.failure,
  harnessSessionId: row.harness_session_id,
  ran:
    row.harness_instance_id === null ||
    row.provider_id === null ||
    row.model_id === null
      ? null
      : {
          instanceId: row.harness_instance_id,
          providerId: row.provider_id,
          modelId: row.model_id,
          thinking: row.thinking,
        },
  messageChars: row.message_chars,
  givenDrafts: row.given_drafts,
  givenSuggestions: row.given_suggestions,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  safetyStops: row.safety_stops,
  recordedEnd: row.recorded_end,
  check: row.checked,
});

const DraftRow = Schema.Struct({
  id: Schema.String,
  round_id: Schema.String,
  goal_id: Schema.String,
  stage: Schema.Int,
  thesis: Schema.String,
  conditions: Schema.String,
  requests: Schema.String,
  why_new: Schema.String,
  created_at: Schema.Finite,
  intent_id: Schema.NullOr(Schema.String),
  side_quest_why: Schema.NullOr(Schema.String),
});

const SuggestionRow = Schema.Struct({
  id: Schema.String,
  draft_id: Schema.String,
  stage: Schema.Int,
  text: Schema.String,
  created_at: Schema.Finite,
});

/** What a challenger's authority check reads: the round and the caller's stage. */
const AuthorityRow = Schema.Struct({
  target_id: Schema.String,
  goal_id: Schema.String,
  round_status: Schema.String,
  write_fence: Schema.Int,
  chain: Schema.NullOr(Schema.String),
  stage_status: Schema.NullOr(Schema.String),
});

/** Who is writing: a challenger stage. Structural, so this module needs nothing of `store.ts`. */
export interface StageWriter {
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly stage: number;
  readonly roundFence: number;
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

/** Any failure inside a chain write, as the one database error a caller handles. */
const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a planner-chain row could not be read or written",
            cause: error,
          });

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

/** A draft's or suggestion's id, derived from who wrote it and its operation id. */
export const derivedChainId = (
  prefix: "drf" | "sug",
  callerScope: string,
  operationId: string,
): string =>
  `${prefix}_${new Bun.CryptoHasher("sha256")
    .update(`${callerScope}:${operationId}`)
    .digest("hex")
    .slice(0, 26)}`;

export const makeChainOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
}) {
  const sql = yield* SqlClient.SqlClient;

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));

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

  const selectStages = SqlSchema.findAll({
    Request: Schema.String,
    Result: StageRow,
    execute: (roundId) =>
      sql`SELECT round_id, stage, kind, definition_id, brief, pill_harness, pill_model,
                 pill_thinking, status, failure, harness_session_id, harness_instance_id,
                 provider_id, model_id, thinking, length(message) AS message_chars,
                 given_drafts, given_suggestions, started_at, ended_at, safety_stops,
                 recorded_end, checked
            FROM round_stages WHERE round_id = ${roundId} ORDER BY stage`,
  });

  /*
   * The same reads over a page of rounds at once (goal port G2, G1 review L4): the Planner
   * tab reads a page of rounds every few seconds while one runs, and a statement per round
   * made that linear in the goal's rounds.
   */
  const selectStagesFor = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: StageRow,
    execute: (roundIds) =>
      sql`SELECT round_id, stage, kind, definition_id, brief, pill_harness, pill_model,
                 pill_thinking, status, failure, harness_session_id, harness_instance_id,
                 provider_id, model_id, thinking, length(message) AS message_chars,
                 given_drafts, given_suggestions, started_at, ended_at, safety_stops,
                 recorded_end, checked
            FROM round_stages WHERE round_id IN ${sql.in(roundIds)}
            ORDER BY round_id, stage`,
  });

  const selectDraftsFor = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: DraftRow,
    execute: (roundIds) =>
      sql`SELECT id, round_id, goal_id, stage, thesis, conditions, requests, why_new,
                 created_at, intent_id, side_quest_why
            FROM round_drafts WHERE round_id IN ${sql.in(roundIds)}
            ORDER BY round_id, stage, created_at, id`,
  });

  const selectSuggestionsFor = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ ...SuggestionRow.fields, round_id: Schema.String }),
    execute: (roundIds) =>
      sql`SELECT id, draft_id, stage, text, created_at, round_id FROM draft_suggestions
            WHERE round_id IN ${sql.in(roundIds)} ORDER BY created_at, id`,
  });

  const selectStageMessage = SqlSchema.findOneOption({
    Request: Schema.Struct({ roundId: Schema.String, stage: Schema.Int }),
    Result: Schema.Struct({ message: Schema.NullOr(Schema.String) }),
    execute: (key) =>
      sql`SELECT message FROM round_stages
            WHERE round_id = ${key.roundId} AND stage = ${key.stage}`,
  });

  const selectDrafts = SqlSchema.findAll({
    Request: Schema.String,
    Result: DraftRow,
    execute: (roundId) =>
      sql`SELECT id, round_id, goal_id, stage, thesis, conditions, requests, why_new,
                 created_at, intent_id, side_quest_why
            FROM round_drafts WHERE round_id = ${roundId}
            ORDER BY stage, created_at, id`,
  });

  const selectSuggestions = SqlSchema.findAll({
    Request: Schema.String,
    Result: SuggestionRow,
    execute: (roundId) =>
      sql`SELECT id, draft_id, stage, text, created_at FROM draft_suggestions
            WHERE round_id = ${roundId} ORDER BY created_at, id`,
  });

  const selectAuthority = SqlSchema.findOneOption({
    Request: Schema.Struct({ roundId: Schema.String, stage: Schema.Int }),
    Result: AuthorityRow,
    execute: (key) =>
      sql`SELECT planner_rounds.target_id AS target_id,
                 planner_rounds.goal_id AS goal_id,
                 planner_rounds.status AS round_status,
                 planner_rounds.write_fence AS write_fence,
                 planner_rounds.chain AS chain,
                 round_stages.status AS stage_status
            FROM planner_rounds
            LEFT JOIN round_stages
              ON round_stages.round_id = planner_rounds.id
             AND round_stages.stage = ${key.stage}
           WHERE planner_rounds.id = ${key.roundId}`,
  });

  const selectReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      request_hash: Schema.String,
      result: Schema.String,
    }),
    execute: (key) =>
      sql`SELECT request_hash, result FROM command_receipts WHERE key = ${key}`,
  });

  /* ── Stages ─────────────────────────────────────────────────────────────── */

  /** The chain's own stages, from 1: its challengers in order, then the main agent. */
  const insertChainStages = (roundId: string, chain: RoundChain) =>
    Effect.forEach(
      chain.plannerChain,
      (agent, index) =>
        sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
              pill_harness, pill_model, pill_thinking, status)
            VALUES (${roundId}, ${index + 1},
                    ${index === chain.plannerChain.length - 1 ? "main" : "challenger"},
                    ${agent.definitionId}, ${agent.brief}, ${agent.pill.harness},
                    ${agent.pill.model}, ${agent.pill.thinking}, 'waiting')`.pipe(
          Effect.mapError(dbFailure("transaction")),
        ),
      { discard: true },
    );

  /**
   * Writes a round's stages from its chain, all `waiting`: the butler's first, as stage
   * {@link BUTLER_STAGE}, when the chain has one, then the chain's own from 1, then
   * {@link fallbackStages} when the goal names a fallback main agent. Called
   * inside `openRound`'s transaction, so a round row never exists without its stages.
   */
  const insertStages = Effect.fnUntraced(function* (
    roundId: string,
    chain: RoundChain,
  ) {
    const butler = chain.butler;
    if (butler !== undefined)
      yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
                   pill_harness, pill_model, pill_thinking, status)
                 VALUES (${roundId}, ${BUTLER_STAGE}, 'butler', ${butler.definitionId},
                         '', ${butler.pill.harness}, ${butler.pill.model},
                         ${butler.pill.thinking}, 'waiting')`.pipe(
        Effect.mapError(dbFailure("transaction")),
      );
    yield* insertChainStages(roundId, chain);
    for (const { stage, kind, agent } of fallbackStages(chain))
      yield* sql`INSERT INTO round_stages (round_id, stage, kind, definition_id, brief,
                   pill_harness, pill_model, pill_thinking, status)
                 VALUES (${roundId}, ${stage}, ${kind}, ${agent.definitionId}, '',
                         ${agent.pill.harness}, ${agent.pill.model},
                         ${agent.pill.thinking}, 'waiting')`.pipe(
        Effect.mapError(dbFailure("transaction")),
      );
  });

  /**
   * Points a round's row back at the last agent that planned it, once an evaluator's session
   * is over (round fallback1): the round's own words are that agent's, and the evaluator's
   * session is on its stage. Nothing where no evaluator ran.
   */
  const pointAtPlanner = (roundId: string) =>
    sql`UPDATE planner_rounds
          SET (harness_session_id, harness_instance_id, provider_id, model_id) =
              (SELECT harness_session_id, harness_instance_id, provider_id, model_id
                 FROM round_stages
                WHERE round_id = ${roundId} AND kind IN ('main', 'fallback')
                  AND harness_session_id IS NOT NULL
                ORDER BY stage DESC LIMIT 1)
        WHERE id = ${roundId}
          AND harness_session_id IN
              (SELECT harness_session_id FROM round_stages
                WHERE round_id = ${roundId} AND kind = 'evaluator')`;

  /**
   * Ends every stage a settling round left open, inside the settlement's transaction: a
   * `running` one is `interrupted` (the round ended under it) and a `waiting` one `not_run`.
   * A supervisor that ran the chain to its end has already closed every stage, so this only
   * changes anything after a stop, a crash or the startup sweep.
   */
  const closeOpenStages = (
    roundId: string,
    endedAt: number,
    /**
     * Why the stage was cut, when the caller knows: the startup sweep says the server
     * stopped under it (`STAGE_STOPPED_BY_SERVER`), so a stage a `SIGKILL` cut reads
     * like one a `SIGTERM` cut rather than like Stop round (goal port P4 review, low).
     */
    failure = "the round ended while this stage was running",
  ) =>
    Effect.andThen(
      sql`UPDATE round_stages
            SET status = 'interrupted', ended_at = ${endedAt},
                failure = COALESCE(failure, ${failure})
          WHERE round_id = ${roundId} AND status = 'running'`,
      Effect.andThen(
        sql`UPDATE round_stages SET status = 'not_run'
          WHERE round_id = ${roundId} AND status = 'waiting'`,
        pointAtPlanner(roundId),
      ),
    ).pipe(Effect.mapError(dbFailure("transaction")));

  const roundStages = (
    roundId: string,
  ): Effect.Effect<readonly StoredStage[], DatabaseError> =>
    Effect.map(query(selectStages(roundId)), (rows) => rows.map(stageOf));

  /** {@link roundStages} for a page of rounds, by round id, in one statement (goal port G2). */
  const roundStagesFor = (
    roundIds: readonly string[],
  ): Effect.Effect<
    ReadonlyMap<string, readonly StoredStage[]>,
    DatabaseError
  > =>
    roundIds.length === 0
      ? Effect.succeed(new Map())
      : Effect.map(query(selectStagesFor(roundIds)), (rows) => {
          const byRound = new Map<string, StoredStage[]>();
          for (const row of rows) {
            const list = byRound.get(row.round_id) ?? [];
            list.push(stageOf(row));
            byRound.set(row.round_id, list);
          }
          return byRound;
        });

  /** One stage's exact message, or `undefined` before it was sent. */
  const stageMessage = (
    roundId: string,
    stage: number,
  ): Effect.Effect<string | undefined, DatabaseError> =>
    Effect.map(query(selectStageMessage({ roundId, stage })), (row) =>
      Option.isNone(row) ? undefined : (row.value.message ?? undefined),
    );

  /**
   * Marks a stage running, with the session it runs in, what it runs on and the exact
   * message it is about to be sent. Also points the round row at this session, so the
   * startup sweep reconciles the stage that was live when a process died.
   */
  const startStage = (
    roundId: string,
    stage: number,
    started: {
      readonly harnessSessionId: string;
      readonly instanceId: string;
      /** What the session is started with (Follow-ups L). Absent: null, read as before 0058. */
      readonly permissions?: string | null | undefined;
      readonly providerId: string;
      readonly modelId: string;
      readonly thinking: string | null;
      readonly message: string;
      readonly givenDrafts: number;
      readonly givenSuggestions: number;
    },
  ) =>
    transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const updated = yield* sql<{ stage: number }>`UPDATE round_stages
            SET status = 'running', started_at = ${now},
                harness_session_id = ${started.harnessSessionId},
                harness_instance_id = ${started.instanceId},
                permissions = ${started.permissions ?? null},
                provider_id = ${started.providerId}, model_id = ${started.modelId},
                thinking = ${started.thinking}, message = ${started.message},
                given_drafts = ${started.givenDrafts},
                given_suggestions = ${started.givenSuggestions}
            WHERE round_id = ${roundId} AND stage = ${stage} AND status = 'waiting'
            RETURNING stage`;
        if (updated.length === 0) return false;
        yield* sql`UPDATE planner_rounds
            SET harness_session_id = ${started.harnessSessionId},
                harness_instance_id = ${started.instanceId},
                provider_id = ${started.providerId}, model_id = ${started.modelId}
            WHERE id = ${roundId} AND status = 'running'`;
        return true;
      }),
    );

  /** Points a running stage, and its round, at the session the harness actually made. */
  const bindStageSession = (
    roundId: string,
    stage: number,
    harnessSessionId: string,
  ) =>
    query(
      Effect.andThen(
        sql`UPDATE round_stages SET harness_session_id = ${harnessSessionId}
            WHERE round_id = ${roundId} AND stage = ${stage}`,
        sql`UPDATE planner_rounds SET harness_session_id = ${harnessSessionId}
            WHERE id = ${roundId} AND status = 'running'`,
      ),
    );

  /**
   * Ends one stage: `done`, `skipped` with why, or `interrupted`. A stage already ended keeps
   * its status, so a late finalizer cannot rewrite what a settlement recorded.
   */
  const finishStage = (
    roundId: string,
    stage: number,
    status: "done" | "skipped" | "interrupted",
    failure: string | null,
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* query(sql`UPDATE round_stages
          SET status = ${status}, ended_at = ${now},
              failure = ${failure}
          WHERE round_id = ${roundId} AND stage = ${stage}
            AND status IN ('waiting', 'running')`);
      yield* query(pointAtPlanner(roundId));
    });

  /**
   * Puts an evaluator's stage that failed back to waiting, for its one more try (round
   * fallback1): the row is one stage's, whichever of its sessions answered. Its message and
   * session are the second's from here on. False when there is nothing to put back.
   */
  const reopenStage = (roundId: string, stage: number) =>
    transaction(
      Effect.map(
        sql<{ stage: number }>`UPDATE round_stages
            SET status = 'waiting', failure = NULL, ended_at = NULL
          WHERE round_id = ${roundId} AND stage = ${stage} AND kind = 'evaluator'
            AND status = 'skipped'
            AND EXISTS (SELECT 1 FROM planner_rounds
                         WHERE id = ${roundId} AND status = 'running')
          RETURNING stage`.pipe(Effect.mapError(dbFailure("transaction"))),
        (rows) => rows.length > 0,
      ),
    );

  /**
   * Adds one answer a safety filter stopped to its stage (round fallback1), as bit sees it:
   * at once, so a server that dies the instant after has it.
   */
  const recordSafetyStop = (roundId: string, stage: number, stop: SafetyStop) =>
    transaction(
      Effect.gen(function* () {
        const found = (yield* selectStages(roundId)).find(
          (row) => row.stage === stage,
        );
        if (found === undefined) return;
        yield* sql`UPDATE round_stages
            SET safety_stops = ${encodeSafetyStops([...found.safety_stops, stop])}
          WHERE round_id = ${roundId} AND stage = ${stage}`;
      }).pipe(Effect.mapError(dbFailure("transaction"))),
    );

  /* ── Drafts and suggestions ─────────────────────────────────────────────── */

  const roundDrafts = (
    roundId: string,
  ): Effect.Effect<readonly StoredDraft[], DatabaseError> =>
    Effect.gen(function* () {
      const drafts = yield* query(selectDrafts(roundId));
      const suggestions = yield* query(selectSuggestions(roundId));
      return drafts.map((row) => ({
        draftId: row.id,
        roundId: row.round_id,
        goalId: row.goal_id,
        stage: row.stage,
        thesis: row.thesis,
        conditions: row.conditions,
        requests: row.requests,
        whyNew: row.why_new,
        ...(row.side_quest_why === null
          ? {}
          : { sideQuestWhy: row.side_quest_why }),
        createdAt: row.created_at,
        intentId: row.intent_id,
        suggestions: suggestions
          .filter((suggestion) => suggestion.draft_id === row.id)
          .map((suggestion) => ({
            suggestionId: suggestion.id,
            draftId: suggestion.draft_id,
            stage: suggestion.stage,
            text: suggestion.text,
            createdAt: suggestion.created_at,
          })),
      }));
    });

  /** {@link roundDrafts} for a page of rounds, by round id, in two statements (goal port G2). */
  const roundDraftsFor = (
    roundIds: readonly string[],
  ): Effect.Effect<
    ReadonlyMap<string, readonly StoredDraft[]>,
    DatabaseError
  > =>
    roundIds.length === 0
      ? Effect.succeed(new Map())
      : Effect.gen(function* () {
          const drafts = yield* query(selectDraftsFor(roundIds));
          const suggestions = yield* query(selectSuggestionsFor(roundIds));
          const byDraft = new Map<
            string,
            StoredDraft["suggestions"][number][]
          >();
          for (const suggestion of suggestions) {
            const list = byDraft.get(suggestion.draft_id) ?? [];
            list.push({
              suggestionId: suggestion.id,
              draftId: suggestion.draft_id,
              stage: suggestion.stage,
              text: suggestion.text,
              createdAt: suggestion.created_at,
            });
            byDraft.set(suggestion.draft_id, list);
          }
          const byRound = new Map<string, StoredDraft[]>();
          for (const row of drafts) {
            const list = byRound.get(row.round_id) ?? [];
            list.push({
              draftId: row.id,
              roundId: row.round_id,
              goalId: row.goal_id,
              stage: row.stage,
              thesis: row.thesis,
              conditions: row.conditions,
              requests: row.requests,
              whyNew: row.why_new,
              ...(row.side_quest_why === null
                ? {}
                : { sideQuestWhy: row.side_quest_why }),
              createdAt: row.created_at,
              intentId: row.intent_id,
              suggestions: byDraft.get(row.id) ?? [],
            });
            byRound.set(row.round_id, list);
          }
          return byRound;
        });

  /** The two fences, read inside the write's transaction. */
  const checkStage = (writer: StageWriter, write: string) =>
    Effect.gen(function* () {
      const found = yield* selectAuthority({
        roundId: writer.roundId,
        stage: writer.stage,
      }).pipe(Effect.mapError(dbFailure("transaction")));
      if (
        Option.isNone(found) ||
        found.value.target_id !== writer.targetId ||
        found.value.goal_id !== writer.goalId
      ) {
        return yield* new ChainWriteRefused({
          reason: "unauthorized",
          detail: `round ${writer.roundId} is not registered for this target and goal, so this stage may not ${write}; nothing was recorded`,
        });
      }
      const row = found.value;
      if (row.round_status !== "running") {
        return yield* new ChainWriteRefused({
          reason: "stale",
          detail: `round ${writer.roundId} is ${row.round_status}; a stage's authority ends with its round, so nothing was recorded`,
        });
      }
      if (row.write_fence !== writer.roundFence) {
        return yield* new ChainWriteRefused({
          reason: "stale",
          detail: `round ${writer.roundId} was superseded (fence ${String(row.write_fence)}, this credential ${String(writer.roundFence)}); nothing was recorded`,
        });
      }
      if (row.stage_status !== "running") {
        return yield* new ChainWriteRefused({
          reason: "stale",
          detail: `stage ${String(writer.stage)} of round ${writer.roundId} is ${row.stage_status ?? "not in this round's chain"}; only the stage running now may ${write}, so nothing was recorded`,
        });
      }
      const chain =
        row.chain === null ? Option.none() : decodeRoundChain(row.chain);
      return {
        limit: Option.isSome(chain) ? chain.value.intentsPerRound : 0,
      };
    });

  /** A receipt's replay, or `undefined` when this operation is new. */
  const replayed = (key: string, requestHash: string) =>
    Effect.gen(function* () {
      const existing = yield* selectReceipt(key).pipe(
        Effect.mapError(dbFailure("transaction")),
      );
      if (Option.isNone(existing)) return undefined;
      if (existing.value.request_hash !== requestHash) {
        return yield* new ChainWriteRefused({
          reason: "conflict",
          detail:
            "this operation id was already used with different input; use a new operation id for a new write",
        });
      }
      return existing.value.result;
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
    sql`INSERT INTO command_receipts (
          key, caller_scope, operation, operation_id, request_hash, result, created_at
        ) VALUES (
          ${input.key}, ${input.callerScope}, ${input.operation}, ${input.operationId},
          ${input.requestHash}, ${JSON.stringify(input.result)}, ${input.at}
        )`.pipe(Effect.mapError(dbFailure("transaction")));

  const DraftCount = SqlSchema.findOne({
    Request: Schema.Struct({ roundId: Schema.String, stage: Schema.Int }),
    Result: Schema.Struct({ saved: Schema.Int }),
    execute: (key) =>
      sql`SELECT COUNT(*) AS saved FROM round_drafts
            WHERE round_id = ${key.roundId} AND stage = ${key.stage}`,
  });

  /**
   * Saves one draft for a challenger stage. Idempotent on the operation id: an exact retry
   * answers the draft it saved and spends no room in the stage's limit.
   */
  const saveDraft = (
    writer: StageWriter,
    input: {
      readonly operationId: string;
      readonly thesis: string;
      readonly conditions: string;
      readonly requests: string;
      readonly whyNew: string;
      /** A side-quest's why (F8b fix 1): absent for an ordinary draft. */
      readonly sideQuestWhy?: string | undefined;
    },
  ) => {
    const key = `${writer.callerScope}:save_draft:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const draftId = derivedChainId(
      "drf",
      writer.callerScope,
      input.operationId,
    );
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        if (prior !== undefined) {
          const count = yield* DraftCount({
            roundId: writer.roundId,
            stage: writer.stage,
          }).pipe(Effect.mapError(dbFailure("transaction")));
          // The round's real limit, read without the stage's fences: a retry after the
          // stage ended still answers what the stage was allowed (fix 1, L10).
          const row = yield* selectAuthority({
            roundId: writer.roundId,
            stage: writer.stage,
          }).pipe(Effect.mapError(dbFailure("transaction")));
          const chain =
            Option.isNone(row) || row.value.chain === null
              ? Option.none()
              : decodeRoundChain(row.value.chain);
          return {
            draftId,
            replayed: true,
            saved: count.saved,
            limit: Option.isSome(chain) ? chain.value.intentsPerRound : 0,
          };
        }
        const { limit } = yield* checkStage(writer, "save a draft");
        const count = yield* DraftCount({
          roundId: writer.roundId,
          stage: writer.stage,
        }).pipe(Effect.mapError(dbFailure("transaction")));
        if (count.saved >= limit) {
          return yield* new ChainWriteRefused({
            reason: "limit",
            detail: `this stage has saved ${String(count.saved)} draft(s), the most a stage may save in this round (Intents per round: ${String(limit)}). This one was NOT saved. Append a suggestion to a draft instead, or stop.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO round_drafts (id, round_id, goal_id, target_id, stage,
              thesis, conditions, requests, why_new, created_at, intent_id,
              side_quest_why)
            VALUES (${draftId}, ${writer.roundId}, ${writer.goalId}, ${writer.targetId},
                    ${writer.stage}, ${input.thesis}, ${input.conditions},
                    ${input.requests}, ${input.whyNew}, ${now}, NULL,
                    ${input.sideQuestWhy ?? null})`.pipe(
          Effect.mapError(dbFailure("transaction")),
        );
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "save_draft",
          operationId: input.operationId,
          requestHash,
          result: { draftId },
          at: now,
        });
        yield* deps
          .appendEvent({
            kind: "plan.draft.saved",
            targetId: writer.targetId,
            callerScope: writer.callerScope,
            intentId: null,
            attemptId: null,
            operation: "save_draft",
            operationId: input.operationId,
            subjectId: draftId,
            payload: {
              draftId,
              roundId: writer.roundId,
              goalId: writer.goalId,
              stage: writer.stage,
              thesis: input.thesis,
            },
            recordedAt: now,
          })
          .pipe(Effect.mapError(dbFailure("transaction")));
        return { draftId, replayed: false, saved: count.saved + 1, limit };
      }),
    );
  };

  const DraftOfRound = SqlSchema.findOneOption({
    Request: Schema.Struct({ roundId: Schema.String, draftId: Schema.String }),
    Result: Schema.Struct({ stage: Schema.Int }),
    execute: (key) =>
      sql`SELECT stage FROM round_drafts
            WHERE id = ${key.draftId} AND round_id = ${key.roundId}`,
  });

  /** Appends a suggestion to an earlier stage's draft in the same round. */
  const appendSuggestion = (
    writer: StageWriter,
    input: {
      readonly operationId: string;
      readonly draftId: string;
      readonly text: string;
    },
  ) => {
    const key = `${writer.callerScope}:append_suggestion:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    const suggestionId = derivedChainId(
      "sug",
      writer.callerScope,
      input.operationId,
    );
    return transaction(
      Effect.gen(function* () {
        const prior = yield* replayed(key, requestHash);
        if (prior !== undefined) return { suggestionId, replayed: true };
        yield* checkStage(writer, "append a suggestion");
        const draft = yield* DraftOfRound({
          roundId: writer.roundId,
          draftId: input.draftId,
        }).pipe(Effect.mapError(dbFailure("transaction")));
        if (Option.isNone(draft)) {
          return yield* new ChainWriteRefused({
            reason: "unknown_draft",
            detail: `no draft ${input.draftId} was saved in this round; read_drafts lists the drafts you may suggest on`,
          });
        }
        if (draft.value.stage >= writer.stage) {
          return yield* new ChainWriteRefused({
            reason: "own_draft",
            detail: `draft ${input.draftId} is this stage's own; suggestions go on an EARLIER stage's draft. Save a new draft instead, or change nothing`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO draft_suggestions (id, draft_id, round_id, stage, text, created_at)
            VALUES (${suggestionId}, ${input.draftId}, ${writer.roundId}, ${writer.stage},
                    ${input.text}, ${now})`.pipe(
          Effect.mapError(dbFailure("transaction")),
        );
        yield* writeReceipt({
          key,
          callerScope: writer.callerScope,
          operation: "append_suggestion",
          operationId: input.operationId,
          requestHash,
          result: { suggestionId },
          at: now,
        });
        yield* deps
          .appendEvent({
            kind: "plan.suggestion.appended",
            targetId: writer.targetId,
            callerScope: writer.callerScope,
            intentId: null,
            attemptId: null,
            operation: "append_suggestion",
            operationId: input.operationId,
            subjectId: suggestionId,
            payload: {
              suggestionId,
              draftId: input.draftId,
              roundId: writer.roundId,
              stage: writer.stage,
            },
            recordedAt: now,
          })
          .pipe(Effect.mapError(dbFailure("transaction")));
        return { suggestionId, replayed: false };
      }),
    );
  };

  return {
    insertStages,
    closeOpenStages,
    roundStages,
    roundStagesFor,
    stageMessage,
    startStage,
    bindStageSession,
    finishStage,
    reopenStage,
    recordSafetyStop,
    roundDrafts,
    roundDraftsFor,
    saveDraft,
    appendSuggestion,
  };
});

export type ChainOperations = Effect.Success<
  ReturnType<typeof makeChainOperations>
>;
