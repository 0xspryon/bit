/**
 * A target's findings (`findings`, `finding_revisions`, `reports`; migration `0052`, findings
 * loop F6a), as the store reads and writes them. Spread into {@link ObservationStore} like
 * the facts and the planner channels, on the target's one connection.
 *
 * ## Where a finding comes from (F6a)
 *
 * A finding intent that completes Positive — its chain ended on positive observations that
 * survived triage — stores **revision 1** of a finding, in the transaction that settles the
 * intent ({@link storeConfirmedFinding}, called from `workerChainStore.endChain` and nowhere
 * else, so F6b moves one call to report acceptance). Claim: the intent's own claim.
 * Observations: the positives it rests on. Evidence: the requests they cite. Impact and
 * limitations: null, not written yet.
 *
 * **At most once per settling.** The call runs only when `endChain`'s own `UPDATE` moved the
 * intent from claimed to `completed_positive`, in the same transaction — a replay, a restart's
 * sweep or a re-delivery of the step finds the intent no longer claimed and writes nothing —
 * and the file holds the rule too: `UNIQUE (source_intent_id, source_settled_at)`, with the
 * insert a no-op on conflict. A finding intent reopened and confirmed again settles again,
 * at a later time, and makes a new finding: duplicates are allowed.
 *
 * ## Revisions
 *
 * {@link updateFinding} (the planner's main agent, `update_finding`) is the only write that
 * moves a revision, and only when report-relevant content changes: claim, impact,
 * limitations, observation ids, evidence ids. An update that changes none of them makes no
 * revision. One whose `base_revision` is not current is refused naming the current one
 * (DECISIONS §16: a qualification recorded meanwhile is never overwritten). Withdrawal
 * ({@link withdrawFinding}, the operator's) is stored on the finding and is not a revision.
 *
 * Reports ({@link recordReport}) are written by tests and fixtures until F6b; a report's
 * staleness is derived (`findingReportState`), never stored.
 */
import {
  type FindingAttemptView,
  type FindingDetailView,
  type FindingMarkerView,
  type FindingObservationView,
  type FindingReportView,
  type FindingRevisionView,
  type FindingSummary,
  type FindingsView,
  type MarkerResult,
  findingNeedsOperator,
  findingOneLine,
  findingReportState,
  withMarkerIds,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import { DatabaseError, asDatabaseError } from "./sql";

/**
 * A finding write this store declined, in words the agent or the operator can act on. Every
 * detail says what was wrong, that nothing was recorded, and what to do instead.
 *
 * - `unauthorized` — the round is not this target's and goal's;
 * - `stale` — the round is no longer running, or was superseded;
 * - `conflict` — an `operation_id` reused with different input;
 * - `unknown_finding` — no such finding on this target;
 * - `base_revision` — the finding moved on since the revision the caller read;
 * - `withdrawn` — the operator withdrew it; it is not updated;
 * - `unknown_ids` — an observation or evidence id that is not this target's;
 * - `invalid` — a blank field, a what-changed over a line, no observation left.
 */
export class FindingWriteRefused extends Schema.TaggedError<FindingWriteRefused>()(
  "FindingWriteRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "stale",
      "conflict",
      "unknown_finding",
      "base_revision",
      "withdrawn",
      "unknown_ids",
      "invalid",
    ]),
    detail: Schema.String,
    /** The finding's current revision, for `base_revision`; null otherwise. */
    currentRevision: Schema.NullOr(Schema.Int),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** The main agent writing an update: its round credential's fields. */
export interface FindingRoundWriter {
  readonly callerScope: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly roundFence: number;
}

/** `update_finding`'s input: omitted fields keep what the finding says. */
export interface FindingUpdateInput {
  readonly operationId: string;
  readonly findingId: string;
  readonly baseRevision: number;
  readonly claim?: string | undefined;
  readonly impact?: string | undefined;
  readonly limitations?: string | undefined;
  readonly observationIds?: readonly string[] | undefined;
  readonly evidenceIds?: readonly string[] | undefined;
  readonly whatChanged: string;
}

export interface FindingUpdateResult {
  readonly findingId: string;
  /** The finding's revision after the call. */
  readonly revision: number;
  /** Whether this call made a revision: false when nothing report-relevant changed. */
  readonly changed: boolean;
  readonly replayed: boolean;
}

/** The longest *what changed* line an update may carry. */
export const WHAT_CHANGED_MAX_CHARS = 300;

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
            reason: "a finding record could not be read or written",
            cause: error,
          });

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

const StringList = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeList = (value: string | null): readonly string[] => {
  if (value === null) return [];
  const decoded = Schema.decodeUnknownOption(StringList)(value);
  return Option.isSome(decoded) ? decoded.value : [];
};

const MarkerResultsJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      marker: Schema.String,
      result: Schema.String,
      note: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeMarkerResults = (value: string | null): readonly MarkerResult[] => {
  if (value === null) return [];
  const decoded = Schema.decodeUnknownOption(MarkerResultsJson)(value);
  if (Option.isNone(decoded)) return [];
  return decoded.value.flatMap((each) =>
    each.result === "observed" ||
    each.result === "not_observed" ||
    each.result === "not_checked"
      ? [{ marker: each.marker, result: each.result, note: each.note ?? null }]
      : [],
  );
};

/** The same list, in the same order, without repeats. */
const distinct = (ids: readonly string[]): string[] => [...new Set(ids)];

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** A text argument as an update takes it: absent is keep; otherwise trimmed. */
const given = (value: string | undefined): string | undefined =>
  value === undefined ? undefined : value.trim();

const FindingRow = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  revision: Schema.Int,
  created_at: Schema.Finite,
  withdrawn_at: Schema.NullOr(Schema.Finite),
  withdraw_reason: Schema.NullOr(Schema.String),
  source_goal_id: Schema.String,
  source_intent_id: Schema.String,
  source_attempt_id: Schema.NullOr(Schema.String),
  claim: Schema.String,
  goal_title: Schema.String,
  goal_ended: Schema.Int,
  intent_question: Schema.String,
  report_source_revision: Schema.NullOr(Schema.Int),
  report_needs_operator: Schema.NullOr(Schema.Int),
});
type FindingRow = typeof FindingRow.Type;

const RevisionRow = Schema.Struct({
  finding_id: Schema.String,
  revision: Schema.Int,
  claim: Schema.String,
  impact: Schema.NullOr(Schema.String),
  limitations: Schema.NullOr(Schema.String),
  observation_ids: Schema.String,
  evidence_ids: Schema.String,
  author: Schema.Literals(["bit", "planner"]),
  round_id: Schema.NullOr(Schema.String),
  harness_session_id: Schema.NullOr(Schema.String),
  what_changed: Schema.String,
  created_at: Schema.Finite,
});
type RevisionRow = typeof RevisionRow.Type;

const revisionView = (row: RevisionRow): FindingRevisionView => ({
  revision: row.revision,
  claim: row.claim,
  impact: row.impact,
  limitations: row.limitations,
  observationIds: decodeList(row.observation_ids),
  evidenceIds: decodeList(row.evidence_ids),
  author: row.author,
  roundId: row.round_id,
  harnessSessionId: row.harness_session_id,
  whatChanged: row.what_changed,
  createdAt: row.created_at,
});

const summaryOf = (row: FindingRow): FindingSummary => ({
  findingId: row.id,
  number: row.number,
  claim: row.claim,
  revision: row.revision,
  createdAt: row.created_at,
  withdrawnAt: row.withdrawn_at,
  withdrawReason: row.withdraw_reason,
  report: findingReportState(
    row.report_source_revision === null
      ? null
      : {
          sourceRevision: row.report_source_revision,
          needsOperator: row.report_needs_operator === 1,
        },
    row.revision,
  ),
  sourceGoal: {
    goalId: row.source_goal_id,
    title: row.goal_title,
    ended: row.goal_ended === 1,
  },
  sourceIntent: {
    intentId: row.source_intent_id,
    question: row.intent_question,
  },
  sourceAttemptId: row.source_attempt_id,
});

/**
 * Needs the operator first, then newest first (A13: one flat list). A stale report does not
 * sort first: nothing can be done about it yet.
 */
export const findingsPageOrder = (
  findings: readonly FindingSummary[],
): FindingSummary[] =>
  [...findings].sort((a, b) => {
    const needs =
      Number(findingNeedsOperator(b)) - Number(findingNeedsOperator(a));
    if (needs !== 0) return needs;
    return b.number - a.number;
  });

export const makeFindingOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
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

  /* ── Reads ─────────────────────────────────────────────────────────────── */

  /** Every finding of the target with its current claim and its newest report. */
  const findingRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: FindingRow,
    execute: (targetId) =>
      sql`SELECT f.id AS id, f.number AS number, f.revision AS revision,
                 f.created_at AS created_at, f.withdrawn_at AS withdrawn_at,
                 f.withdraw_reason AS withdraw_reason, f.source_goal_id AS source_goal_id,
                 f.source_intent_id AS source_intent_id,
                 f.source_attempt_id AS source_attempt_id,
                 r.claim AS claim, goals.title AS goal_title,
                 (goals.ended_at IS NOT NULL) AS goal_ended,
                 intents.question AS intent_question,
                 (SELECT source_revision FROM reports WHERE reports.finding_id = f.id
                   ORDER BY created_at DESC, rowid DESC LIMIT 1) AS report_source_revision,
                 (SELECT needs_operator FROM reports WHERE reports.finding_id = f.id
                   ORDER BY created_at DESC, rowid DESC LIMIT 1) AS report_needs_operator
            FROM findings AS f
            JOIN finding_revisions AS r
              ON r.finding_id = f.id AND r.revision = f.revision
            JOIN goals ON goals.id = f.source_goal_id
            JOIN intents ON intents.id = f.source_intent_id
           WHERE f.target_id = ${targetId}
           ORDER BY f.number`,
  });

  /** The target's findings, oldest first: what `list_findings` pages and briefs list. */
  const findingSummaries = Effect.fn("ObservationStore.findingSummaries")(
    function* (targetId: string) {
      return (yield* query(findingRows(targetId))).map(summaryOf);
    },
  );

  /** The Findings page (A13): needs the operator first, then newest. */
  const findingsForTarget = Effect.fn("ObservationStore.findingsForTarget")(
    function* (targetId: string) {
      const all = yield* findingSummaries(targetId);
      const view: FindingsView = {
        findings: findingsPageOrder(all),
        needsYou: all.filter(findingNeedsOperator).length,
      };
      return view;
    },
  );

  const revisionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: RevisionRow,
    execute: (findingId) =>
      sql`SELECT finding_id, revision, claim, impact, limitations, observation_ids,
                 evidence_ids, author, round_id, harness_session_id, what_changed, created_at
            FROM finding_revisions WHERE finding_id = ${findingId}
           ORDER BY revision DESC`,
  });

  const ReportRow = Schema.Struct({
    source_revision: Schema.Int,
    content: Schema.String,
    review_notes: Schema.NullOr(Schema.String),
    needs_operator: Schema.Int,
    created_at: Schema.Finite,
  });
  const newestReport = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ReportRow,
    execute: (findingId) =>
      sql`SELECT source_revision, content, review_notes, needs_operator, created_at
            FROM reports WHERE finding_id = ${findingId}
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  });

  const IntentRow = Schema.Struct({
    id: Schema.String,
    goal_id: Schema.String,
    question: Schema.String,
    status: Schema.String,
  });
  const intentOf = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IntentRow,
    execute: (intentId) =>
      sql`SELECT id, goal_id, question, status FROM intents WHERE id = ${intentId}`,
  });

  const MarkerRow = Schema.Struct({
    kind: Schema.Literals(["present", "absent", "negative_control"]),
    text: Schema.String,
  });
  const markersOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: MarkerRow,
    execute: (intentId) =>
      sql`SELECT kind, text FROM finding_intent_markers
           WHERE intent_id = ${intentId} ORDER BY position`,
  });

  const AttemptRow = Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    end_verdict: Schema.NullOr(Schema.String),
    end_marker_results: Schema.NullOr(Schema.String),
    harness_instance_id: Schema.NullOr(Schema.String),
    provider_id: Schema.String,
    model_id: Schema.String,
    started_at: Schema.Finite,
    ended_at: Schema.NullOr(Schema.Finite),
  });
  const attemptsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: AttemptRow,
    execute: (intentId) =>
      sql`SELECT id, status, end_verdict, end_marker_results, harness_instance_id,
                 provider_id, model_id, started_at, ended_at
            FROM attempts WHERE intent_id = ${intentId}
           ORDER BY started_at, id`,
  });

  const ObservationRow = Schema.Struct({
    id: Schema.String,
    goal_id: Schema.String,
    goal_title: Schema.String,
    goal_ended: Schema.Int,
    intent_id: Schema.String,
    outcome: Schema.String,
    result_line: Schema.NullOr(Schema.String),
    tested_claim: Schema.String,
  });
  const observationsOfTarget = (targetId: string, ids: readonly string[]) =>
    ids.length === 0
      ? Effect.succeed([] as (typeof ObservationRow.Type)[])
      : SqlSchema.findAll({
          Request: Schema.Void,
          Result: ObservationRow,
          execute: () =>
            sql`SELECT o.id AS id, goals.id AS goal_id, goals.title AS goal_title,
                       (goals.ended_at IS NOT NULL) AS goal_ended, o.intent_id AS intent_id,
                       o.outcome AS outcome, o.result_line AS result_line,
                       o.tested_claim AS tested_claim
                  FROM observations AS o
                  JOIN intents ON intents.id = o.intent_id
                  JOIN goals ON goals.id = intents.goal_id
                 WHERE o.target_id = ${targetId} AND o.id IN ${sql.in(ids)}`,
        })(undefined);

  /**
   * One finding's page (A14) at its current revision or, with `revision`, an old one opened
   * read-only. `undefined` when the target has no such finding or the finding no such
   * revision.
   */
  const findingDetail = Effect.fn("ObservationStore.findingDetail")(function* (
    targetId: string,
    findingId: string,
    revision?: number,
  ) {
    const row = (yield* query(findingRows(targetId))).find(
      (each) => each.id === findingId,
    );
    if (row === undefined) return undefined;
    const history = (yield* query(revisionRows(findingId))).map(revisionView);
    const shown =
      revision === undefined
        ? history.find((each) => each.revision === row.revision)
        : history.find((each) => each.revision === revision);
    if (shown === undefined) return undefined;
    const report = yield* query(newestReport(findingId));
    const intent = yield* query(intentOf(row.source_intent_id));
    const markers = yield* query(markersOf(row.source_intent_id));
    const attempts = yield* query(attemptsOf(row.source_intent_id));
    const confirming = attempts.find(
      (attempt) => attempt.id === row.source_attempt_id,
    );
    const results = new Map(
      decodeMarkerResults(confirming?.end_marker_results ?? null).map(
        (each) => [each.marker, each] as const,
      ),
    );
    const observations = yield* query(
      observationsOfTarget(targetId, shown.observationIds),
    );
    const byId = new Map(observations.map((each) => [each.id, each] as const));
    const reportView: FindingReportView | null = Option.isNone(report)
      ? null
      : {
          sourceRevision: report.value.source_revision,
          content: report.value.content,
          reviewNotes: report.value.review_notes,
          needsOperator: report.value.needs_operator === 1,
          createdAt: report.value.created_at,
        };
    const view: FindingDetailView = {
      finding: summaryOf(row),
      shown,
      history,
      report: reportView,
      intent: Option.isNone(intent)
        ? {
            intentId: row.source_intent_id,
            goalId: row.source_goal_id,
            question: row.intent_question,
            status: "unknown",
          }
        : {
            intentId: intent.value.id,
            goalId: intent.value.goal_id,
            question: intent.value.question,
            status: intent.value.status,
          },
      markers: withMarkerIds(markers).map((marker): FindingMarkerView => {
        const result = results.get(marker.id);
        return {
          kind: marker.kind,
          text: marker.text,
          result: result?.result ?? null,
          note: result?.note ?? null,
        };
      }),
      attempts: attempts.map((attempt, index): FindingAttemptView => ({
        attemptId: attempt.id,
        number: index + 1,
        status: attempt.status,
        verdict: attempt.end_verdict,
        worker: `${attempt.harness_instance_id ?? attempt.provider_id} · ${attempt.model_id}`,
        startedAt: attempt.started_at,
        endedAt: attempt.ended_at,
      })),
      observations: shown.observationIds.flatMap(
        (id): FindingObservationView[] => {
          const found = byId.get(id);
          return found === undefined
            ? []
            : [
                {
                  observationId: found.id,
                  goalId: found.goal_id,
                  goalTitle: found.goal_title,
                  goalEnded: found.goal_ended === 1,
                  intentId: found.intent_id,
                  outcome: found.outcome,
                  line: findingOneLine(
                    found.result_line ?? found.tested_claim,
                    300,
                  ),
                },
              ];
        },
      ),
    };
    return view;
  });

  /**
   * The findings each intent of the goal made, oldest first, as its confirmed line in the
   * brief names them (F5's line said they would come with F6).
   */
  const findingsByIntent = Effect.fn("ObservationStore.findingsByIntent")(
    function* (targetId: string, goalId: string) {
      const byIntent = new Map<string, FindingSummary[]>();
      for (const finding of yield* findingSummaries(targetId)) {
        if (finding.sourceGoal.goalId !== goalId) continue;
        const list = byIntent.get(finding.sourceIntent.intentId) ?? [];
        list.push(finding);
        byIntent.set(finding.sourceIntent.intentId, list);
      }
      return byIntent;
    },
  );

  /* ── Revision 1: a confirmed finding intent ────────────────────────────── */

  const SourceIntent = Schema.Struct({
    target_id: Schema.String,
    goal_id: Schema.String,
    kind: Schema.String,
    question: Schema.String,
    status: Schema.String,
  });
  const sourceIntent = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SourceIntent,
    execute: (intentId) =>
      sql`SELECT target_id, goal_id, kind, question, status FROM intents
           WHERE id = ${intentId}`,
  });

  const PositiveRow = Schema.Struct({
    id: Schema.String,
    attempt_id: Schema.String,
    ended: Schema.Int,
  });
  /** The positives standing in the intent's last run, by sequence. */
  const lastRunPositives = SqlSchema.findAll({
    Request: Schema.String,
    Result: PositiveRow,
    execute: (intentId) =>
      sql`SELECT o.id AS id, o.attempt_id AS attempt_id,
                 (attempts.end_at IS NOT NULL) AS ended
            FROM counted_observations AS o
            JOIN attempts ON attempts.id = o.attempt_id
           WHERE o.intent_id = ${intentId} AND o.outcome = 'positive'
             AND attempts.chain_run = (SELECT MAX(chain_run) FROM attempts
                                        WHERE intent_id = ${intentId})
           ORDER BY o.sequence`,
  });

  const ConfirmingRow = Schema.Struct({ id: Schema.String });
  /** The newest attempt of the last run that its worker ended Positive. */
  const positiveEnd = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ConfirmingRow,
    execute: (intentId) =>
      sql`SELECT id FROM attempts
           WHERE intent_id = ${intentId} AND end_verdict = 'positive'
             AND chain_run = (SELECT MAX(chain_run) FROM attempts
                               WHERE intent_id = ${intentId})
           ORDER BY end_at DESC, started_at DESC LIMIT 1`,
  });

  const RequestRow = Schema.Struct({ caido_id: Schema.String });

  const NextNumber = Schema.Struct({ next: Schema.Int });
  const nextNumber = SqlSchema.findOne({
    Request: Schema.Void,
    Result: NextNumber,
    execute: () =>
      sql`SELECT COALESCE(MAX(number), 0) + 1 AS next FROM findings`,
  });

  /**
   * Stores revision 1 of a finding for a finding intent that has just completed Positive,
   * **in the caller's transaction** — `endChain`'s, the one that moved the intent — and
   * answers the finding's id, or `undefined` when nothing was stored: the intent is not a
   * finding intent or not `completed_positive`, or this settling already made one.
   *
   * `settledAt` is the settling's own time, the intent's `completed_at`: with the intent it
   * is the settling's identity, which the file holds unique.
   */
  const storeConfirmedFinding = Effect.fnUntraced(function* (input: {
    readonly intentId: string;
    readonly settledAt: number;
  }) {
    const found = yield* inTx(sourceIntent(input.intentId));
    if (Option.isNone(found)) return undefined;
    const intent = found.value;
    if (intent.kind !== "finding" || intent.status !== "completed_positive")
      return undefined;
    const positives = yield* inTx(lastRunPositives(input.intentId));
    // The positives of attempts its workers ended, as the brief's "confirmed by" reads them
    // (`intentResultOf`); a run whose positives no end covers falls back to all of them.
    const ended = positives.filter((positive) => positive.ended === 1);
    const resting = ended.length > 0 ? ended : positives;
    const observationIds = distinct(resting.map((positive) => positive.id));
    const confirming = yield* inTx(positiveEnd(input.intentId));
    const sourceAttemptId = Option.isSome(confirming)
      ? confirming.value.id
      : (resting.at(-1)?.attempt_id ?? null);
    const evidenceIds: string[] = [];
    for (const observationId of observationIds) {
      const requests = yield* inTx(
        SqlSchema.findAll({
          Request: Schema.String,
          Result: RequestRow,
          execute: (id) =>
            sql`SELECT caido_id FROM observation_requests
                 WHERE observation_id = ${id} ORDER BY position`,
        })(observationId),
      );
      evidenceIds.push(...requests.map((request) => request.caido_id));
    }
    const number = (yield* inTx(nextNumber(undefined))).next;
    const findingId = `F-${String(number)}`;
    const inserted = yield* inTx(sql<{ id: string }>`INSERT INTO findings (
          id, number, target_id, source_goal_id, source_intent_id, source_attempt_id,
          source_settled_at, revision, created_at
        ) VALUES (
          ${findingId}, ${number}, ${intent.target_id}, ${intent.goal_id},
          ${input.intentId}, ${sourceAttemptId}, ${input.settledAt}, 1, ${input.settledAt}
        )
        ON CONFLICT (source_intent_id, source_settled_at) DO NOTHING
        RETURNING id`);
    if (inserted.length === 0) return undefined;
    yield* inTx(sql`INSERT INTO finding_revisions (
          finding_id, revision, claim, impact, limitations, observation_ids, evidence_ids,
          author, what_changed, created_at
        ) VALUES (
          ${findingId}, 1, ${intent.question}, NULL, NULL,
          ${JSON.stringify(observationIds)}, ${JSON.stringify(distinct(evidenceIds))},
          'bit', ${"Confirmed: its finding intent completed positive."}, ${input.settledAt}
        )`);
    yield* inTx(
      deps.appendEvent({
        kind: "finding.stored",
        targetId: intent.target_id,
        callerScope: null,
        intentId: input.intentId,
        attemptId: null,
        operation: "store_finding",
        operationId: null,
        subjectId: findingId,
        payload: {
          findingId,
          goalId: intent.goal_id,
          intentId: input.intentId,
          attemptId: sourceAttemptId,
          claim: intent.question,
          observationIds,
        },
        recordedAt: input.settledAt,
      }),
    );
    return findingId;
  });

  /* ── The planner's update ──────────────────────────────────────────────── */

  const selectReceipt = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      request_hash: Schema.String,
      result: Schema.String,
    }),
    execute: (key) =>
      sql`SELECT request_hash, result FROM command_receipts WHERE key = ${key}`,
  });

  const RoundAuthority = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      target_id: Schema.String,
      goal_id: Schema.String,
      status: Schema.String,
      write_fence: Schema.Int,
      main_session: Schema.NullOr(Schema.String),
    }),
    execute: (roundId) =>
      sql`SELECT r.target_id AS target_id, r.goal_id AS goal_id, r.status AS status,
                 r.write_fence AS write_fence,
                 COALESCE((SELECT harness_session_id FROM round_stages
                            WHERE round_stages.round_id = r.id AND kind = 'main'),
                          r.harness_session_id) AS main_session
            FROM planner_rounds AS r WHERE r.id = ${roundId}`,
  });

  const refused = (
    reason: FindingWriteRefused["reason"],
    detail: string,
    currentRevision: number | null = null,
  ) => new FindingWriteRefused({ reason, detail, currentRevision });

  const FindingState = Schema.Struct({
    target_id: Schema.String,
    revision: Schema.Int,
    withdrawn_at: Schema.NullOr(Schema.Finite),
    withdraw_reason: Schema.NullOr(Schema.String),
  });
  const findingState = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: FindingState,
    execute: (findingId) =>
      sql`SELECT target_id, revision, withdrawn_at, withdraw_reason FROM findings
           WHERE id = ${findingId}`,
  });

  const IdRow = Schema.Struct({ id: Schema.String });

  /**
   * The planner's main agent qualifies a finding (`update_finding`). Receipt-keyed on the
   * operation id: the same id and input replays the first answer; the same id with other
   * input is a conflict. Refused, writing nothing, when the round is not live, the finding
   * is not this target's or is withdrawn, `baseRevision` is not current, or an id it names
   * is not this target's. An update that changes nothing makes no revision.
   */
  const updateFinding = (
    writer: FindingRoundWriter,
    input: FindingUpdateInput,
  ) => {
    const key = `${writer.callerScope}:update_finding:${input.operationId}`;
    const requestHash = hashOf({ scope: writer.callerScope, input });
    return transaction(
      Effect.gen(function* () {
        const prior = yield* inTx(selectReceipt(key));
        if (Option.isSome(prior)) {
          if (prior.value.request_hash !== requestHash)
            return yield* refused(
              "conflict",
              "this operation_id was already used with different input, so nothing was recorded; send a new operation_id for a new update",
            );
          const stored = JSON.parse(prior.value.result) as FindingUpdateResult;
          const result: FindingUpdateResult = { ...stored, replayed: true };
          return result;
        }

        const round = yield* inTx(RoundAuthority(writer.roundId));
        if (
          Option.isNone(round) ||
          round.value.target_id !== writer.targetId ||
          round.value.goal_id !== writer.goalId
        )
          return yield* refused(
            "unauthorized",
            `round ${writer.roundId} is not registered for this target and goal, so it may not update a finding; nothing was recorded`,
          );
        if (round.value.status !== "running")
          return yield* refused(
            "stale",
            `round ${writer.roundId} is ${round.value.status}; a round's authority ends with it, so nothing was recorded. Stop; the next round can make the update.`,
          );
        if (round.value.write_fence !== writer.roundFence)
          return yield* refused(
            "stale",
            `round ${writer.roundId} was superseded, so nothing was recorded. Stop; the next round can make the update.`,
          );

        const state = yield* inTx(findingState(input.findingId));
        if (Option.isNone(state) || state.value.target_id !== writer.targetId)
          return yield* refused(
            "unknown_finding",
            `${input.findingId} is not a finding of this target, so nothing was recorded. list_findings lists every finding by id (F-1, F-2, …); use one of those.`,
          );
        const finding = state.value;
        if (finding.withdrawn_at !== null)
          return yield* refused(
            "withdrawn",
            `${input.findingId} was withdrawn by the operator, so it is not updated and nothing was recorded. Their reason: "${finding.withdraw_reason ?? ""}". Leave it as it is and do not raise it again; if an observation supports a different claim, that is a new finding intent.`,
          );
        if (input.baseRevision !== finding.revision)
          return yield* refused(
            "base_revision",
            `${input.findingId} is at revision ${String(finding.revision)}, and you sent base_revision ${String(input.baseRevision)}: it changed since the revision you read, so nothing was recorded and nothing was overwritten. Read it again with read_finding("${input.findingId}"), then send your change against revision ${String(finding.revision)} if it still applies.`,
            finding.revision,
          );

        const whatChanged = findingOneLine(input.whatChanged, 100_000);
        if (whatChanged === "")
          return yield* refused(
            "invalid",
            "what_changed is blank, so nothing was recorded. Say in one line what this update changes and why: which observation qualifies the finding, and how.",
          );
        if (Array.from(whatChanged).length > WHAT_CHANGED_MAX_CHARS)
          return yield* refused(
            "invalid",
            `what_changed is ${String(Array.from(whatChanged).length)} characters; it is one line of at most ${String(WHAT_CHANGED_MAX_CHARS)}. Nothing was recorded. Say what changed in a sentence; the fields themselves carry the detail.`,
          );
        const claim = given(input.claim);
        const impact = given(input.impact);
        const limitations = given(input.limitations);
        for (const [name, value] of [
          ["claim", claim],
          ["impact", impact],
          ["limitations", limitations],
        ] as const)
          if (value === "")
            return yield* refused(
              "invalid",
              `${name} is blank, so nothing was recorded. Leave ${name} out to keep what the finding says, or send its new text.`,
            );
        const observationIds =
          input.observationIds === undefined
            ? undefined
            : distinct(input.observationIds.map((id) => id.trim()));
        const evidenceIds =
          input.evidenceIds === undefined
            ? undefined
            : distinct(input.evidenceIds.map((id) => id.trim()));
        if (observationIds !== undefined && observationIds.length === 0)
          return yield* refused(
            "invalid",
            "observation_ids is empty, so nothing was recorded: a finding rests on at least one observation. Leave observation_ids out to keep the ones it has, or send the whole list it should rest on.",
          );

        // Ids it names must exist on this target: a standing observation, a cited request.
        if (observationIds !== undefined) {
          const known = new Set(
            (yield* inTx(
              SqlSchema.findAll({
                Request: Schema.Void,
                Result: IdRow,
                execute: () =>
                  sql`SELECT id FROM counted_observations
                       WHERE target_id = ${writer.targetId}
                         AND id IN ${sql.in(observationIds)}`,
              })(undefined),
            )).map((row) => row.id),
          );
          const unknown = observationIds.filter((id) => !known.has(id));
          if (unknown.length > 0)
            return yield* refused(
              "unknown_ids",
              `observation_ids names ${unknown.join(", ")}, which ${unknown.length === 1 ? "is not an observation" : "are not observations"} of this target (or ${unknown.length === 1 ? "was" : "were"} dismissed by triage). Nothing was recorded. Name observations by their id as read_observation or the briefing gives them, and send the whole list again.`,
            );
        }
        if (evidenceIds !== undefined && evidenceIds.length > 0) {
          const known = new Set(
            (yield* inTx(
              SqlSchema.findAll({
                Request: Schema.Void,
                Result: Schema.Struct({ id: Schema.String }),
                execute: () =>
                  sql`SELECT DISTINCT r.caido_id AS id FROM observation_requests AS r
                        JOIN observations AS o ON o.id = r.observation_id
                       WHERE o.target_id = ${writer.targetId}
                         AND r.caido_id IN ${sql.in(evidenceIds)}`,
              })(undefined),
            )).map((row) => row.id),
          );
          const unknown = evidenceIds.filter((id) => !known.has(id));
          if (unknown.length > 0)
            return yield* refused(
              "unknown_ids",
              `evidence_ids names ${unknown.join(", ")}, which no observation of this target cites. Nothing was recorded. Evidence ids are the proxy request ids observations cite (read_observation shows them); send the whole list again with only those.`,
            );
        }

        const current = (yield* inTx(revisionRows(input.findingId))).find(
          (row) => row.revision === finding.revision,
        );
        if (current === undefined)
          return yield* refused(
            "unknown_finding",
            `${input.findingId} has no stored revision ${String(finding.revision)}, so nothing was recorded; read it again with read_finding.`,
          );
        const next = {
          claim: claim ?? current.claim,
          impact: impact ?? current.impact,
          limitations: limitations ?? current.limitations,
          observationIds: observationIds ?? decodeList(current.observation_ids),
          evidenceIds: evidenceIds ?? decodeList(current.evidence_ids),
        };
        const changed =
          next.claim !== current.claim ||
          next.impact !== current.impact ||
          next.limitations !== current.limitations ||
          !sameList(next.observationIds, decodeList(current.observation_ids)) ||
          !sameList(next.evidenceIds, decodeList(current.evidence_ids));
        const now = yield* Clock.currentTimeMillis;
        const revision = changed ? finding.revision + 1 : finding.revision;
        if (changed) {
          yield* inTx(sql`INSERT INTO finding_revisions (
                finding_id, revision, claim, impact, limitations, observation_ids,
                evidence_ids, author, round_id, harness_session_id, caller_scope,
                operation_id, what_changed, created_at
              ) VALUES (
                ${input.findingId}, ${revision}, ${next.claim}, ${next.impact},
                ${next.limitations}, ${JSON.stringify(next.observationIds)},
                ${JSON.stringify(next.evidenceIds)}, 'planner', ${writer.roundId},
                ${round.value.main_session}, ${writer.callerScope}, ${input.operationId},
                ${whatChanged}, ${now}
              )`);
          const moved = yield* inTx(sql<{ id: string }>`UPDATE findings
              SET revision = ${revision}
              WHERE id = ${input.findingId} AND revision = ${finding.revision}
                AND withdrawn_at IS NULL
              RETURNING id`);
          if (moved.length === 0)
            return yield* refused(
              "base_revision",
              `${input.findingId} changed while this update was written, so nothing was recorded. Read it again with read_finding("${input.findingId}").`,
            );
          yield* inTx(
            deps.appendEvent({
              kind: "finding.updated",
              targetId: writer.targetId,
              callerScope: writer.callerScope,
              intentId: null,
              attemptId: null,
              operation: "update_finding",
              operationId: input.operationId,
              subjectId: input.findingId,
              payload: {
                findingId: input.findingId,
                goalId: writer.goalId,
                roundId: writer.roundId,
                revision,
                whatChanged,
              },
              recordedAt: now,
            }),
          );
        }
        const result: FindingUpdateResult = {
          findingId: input.findingId,
          revision,
          changed,
          replayed: false,
        };
        yield* inTx(sql`INSERT INTO command_receipts (
              key, caller_scope, operation, operation_id, request_hash, result, created_at
            ) VALUES (
              ${key}, ${writer.callerScope}, 'update_finding', ${input.operationId},
              ${requestHash}, ${JSON.stringify(result)}, ${now}
            )`);
        return result;
      }),
    );
  };

  /* ── The operator's withdrawal ─────────────────────────────────────────── */

  /**
   * The operator withdraws a finding, with a required reason. Not a revision: its report's
   * state does not change. Refused when the reason is blank or the finding is already
   * withdrawn; no un-withdraw.
   */
  const withdrawFinding = Effect.fn("ObservationStore.withdrawFinding")(
    function* (targetId: string, findingId: string, reason: string) {
      const why = reason.trim();
      return yield* transaction(
        Effect.gen(function* () {
          const state = yield* inTx(findingState(findingId));
          if (Option.isNone(state) || state.value.target_id !== targetId)
            return yield* refused(
              "unknown_finding",
              `${findingId} is not a finding of this target; nothing was withdrawn`,
            );
          if (why === "")
            return yield* refused(
              "invalid",
              "A withdrawal needs a reason: agents keep seeing the finding as withdrawn, with your reason, so they do not raise it again. Nothing was withdrawn.",
            );
          if (state.value.withdrawn_at !== null)
            return yield* refused(
              "withdrawn",
              `${findingId} is already withdrawn ("${state.value.withdraw_reason ?? ""}"); there is no un-withdraw and nothing changed`,
            );
          const now = yield* Clock.currentTimeMillis;
          yield* inTx(sql`UPDATE findings
              SET withdrawn_at = ${now}, withdraw_reason = ${why}
              WHERE id = ${findingId} AND withdrawn_at IS NULL`);
          yield* inTx(
            deps.appendEvent({
              kind: "finding.withdrawn",
              targetId,
              callerScope: null,
              intentId: null,
              attemptId: null,
              operation: "withdraw_finding",
              operationId: null,
              subjectId: findingId,
              payload: {
                findingId,
                reason: why,
                revision: state.value.revision,
              },
              recordedAt: now,
            }),
          );
        }),
      );
    },
  );

  /* ── Reports: written by F6b, by tests and fixtures until then ─────────── */

  /**
   * Stores a report written from one revision of a finding. **Not reachable from any agent or
   * route in F6a**: tests and fixtures seed one so the page and the stale derivation can be
   * exercised; F6b's report acceptance is its caller.
   */
  const recordReport = Effect.fn("ObservationStore.recordReport")(
    function* (input: {
      readonly findingId: string;
      readonly sourceRevision: number;
      readonly content: string;
      readonly reviewNotes?: string | null;
      readonly needsOperator?: boolean;
      readonly at?: number;
    }) {
      const now = input.at ?? (yield* Clock.currentTimeMillis);
      const id = prefixed("rep");
      yield* query(sql`INSERT INTO reports (
            id, finding_id, source_revision, content, review_notes, needs_operator, created_at
          ) VALUES (
            ${id}, ${input.findingId}, ${input.sourceRevision}, ${input.content},
            ${input.reviewNotes ?? null}, ${input.needsOperator === true ? 1 : 0}, ${now}
          )`);
      return id;
    },
  );

  return {
    findingSummaries,
    findingsForTarget,
    findingDetail,
    findingsByIntent,
    storeConfirmedFinding,
    updateFinding,
    withdrawFinding,
    recordReport,
  };
});

export type FindingOperations = Effect.Success<
  ReturnType<typeof makeFindingOperations>
>;
