/**
 * A target's findings (`findings`, `finding_revisions`, `reports`; migration `0052`, findings
 * loop F6a), as the store reads and writes them. Spread into {@link ObservationStore} like
 * the facts and the planner channels, on the target's one connection.
 *
 * ## Where a finding comes from (F6b-1)
 *
 * A worker's report on a finding intent, accepted: `reportStore.ts` stores **revision 1** of
 * the finding and its report in the transaction that accepts the report. Claim, impact and
 * limitations: the report's. Observations: the counted positives of the worker's session.
 * Evidence: the requests the report cites. Once per report (`findings.source_report_id` is
 * unique); the file still holds `UNIQUE (source_intent_id, source_settled_at)`, the
 * acceptance's time. A finding intent reopened and confirmed again by another report makes
 * a new finding: duplicates are allowed. (F6a stored revision 1 when the intent completed
 * Positive; that trigger is gone.)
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
 * A report's row is written at acceptance ({@link recordReport} stays for tests and
 * fixtures); its staleness is derived (`findingReportState`), never stored.
 */
import {
  type FindingAttemptView,
  type FindingBuiltOnView,
  type FindingDetailView,
  type FindingMarkerView,
  type FindingObservationView,
  type FindingReportView,
  type FindingRevisionView,
  type FindingSummary,
  type FindingsView,
  type MarkerResult,
  GoalStatus,
  findingNeedsOperator,
  findingOneLine,
  findingReportState,
  withMarkerIds,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { prefixed } from "./identifier";
import { decodeIdentities } from "./reportStore";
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

/** The requests an accepted report gave for each of its markers, by the marker's id. */
const ReportMarkersJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      marker: Schema.String,
      requestIds: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);
const decodeMarkerRequests = (
  value: string | null,
): ReadonlyMap<string, readonly string[]> => {
  const decoded =
    value === null
      ? Option.none()
      : Schema.decodeUnknownOption(ReportMarkersJson)(value);
  return new Map(
    Option.isNone(decoded)
      ? []
      : decoded.value.map((each) => [each.marker, each.requestIds ?? []]),
  );
};

/** The same list, in the same order, without repeats. */
const distinct = (ids: readonly string[]): string[] => [...new Set(ids)];

/**
 * The same ids, whatever their order (F6a review 1, L6): what a finding rests on is a set,
 * so sending its ids again in another order changes nothing a report says and makes no
 * revision. Both lists are already without repeats.
 */
const sameIds = (a: readonly string[], b: readonly string[]): boolean => {
  const mine = new Set(a);
  return a.length === b.length && b.every((id) => mine.has(id));
};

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
  goal_ended_at: Schema.NullOr(Schema.Finite),
  intent_question: Schema.String,
  intent_status: Schema.String,
  intent_created_at: Schema.Finite,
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
                 goals.ended_at AS goal_ended_at,
                 intents.question AS intent_question, intents.status AS intent_status,
                 intents.created_at AS intent_created_at,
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

  /**
   * A finding's proofs as bit recorded them, and the submitted report it was accepted from
   * (findings loop F6b-2, A14 P1/P2/P7). The folder is read off disk by the caller, never
   * here.
   */
  const ProofsRow = Schema.Struct({
    proofs_folder: Schema.NullOr(Schema.String),
    proofs_copied_at: Schema.NullOr(Schema.Finite),
    source_report_id: Schema.NullOr(Schema.String),
    proof_files: Schema.NullOr(Schema.String),
    cited_requests: Schema.NullOr(Schema.String),
    decided_by: Schema.NullOr(Schema.String),
    identities: Schema.NullOr(Schema.String),
    marker_results: Schema.NullOr(Schema.String),
  });
  const proofsRowOf = SqlSchema.findOneOption({
    Request: Schema.Struct({
      targetId: Schema.String,
      findingId: Schema.String,
    }),
    Result: ProofsRow,
    execute: ({ targetId, findingId }) =>
      sql`SELECT f.proofs_folder AS proofs_folder, f.proofs_copied_at AS proofs_copied_at,
                 f.source_report_id AS source_report_id, s.proof_files AS proof_files,
                 s.cited_requests AS cited_requests, s.decided_by AS decided_by,
                 s.identities AS identities, s.marker_results AS marker_results
            FROM findings AS f
            LEFT JOIN report_submissions AS s ON s.id = f.source_report_id
           WHERE f.target_id = ${targetId} AND f.id = ${findingId}`,
  });
  const stringList = (json: string | null): string[] => {
    if (json === null) return [];
    try {
      const parsed: unknown = JSON.parse(json);
      return Array.isArray(parsed)
        ? parsed.filter((each): each is string => typeof each === "string")
        : [];
    } catch {
      return [];
    }
  };

  /**
   * A finding's proofs as recorded (findings loop F6b-2): the folder, when bit marked the
   * copy done, the file names its accepted report listed and the requests it cited.
   * `undefined` for an unknown finding; `null` folder for one with none recorded.
   */
  const findingProofs = Effect.fn("ObservationStore.findingProofs")(function* (
    targetId: string,
    findingId: string,
  ) {
    const row = yield* query(proofsRowOf({ targetId, findingId }));
    if (Option.isNone(row)) return undefined;
    return {
      folder: row.value.proofs_folder,
      copiedAt: row.value.proofs_copied_at,
      reportId: row.value.source_report_id,
      files: stringList(row.value.proof_files),
      cited: stringList(row.value.cited_requests),
      decidedBy: row.value.decided_by,
      identities: decodeIdentities(row.value.identities),
      markerRequests: decodeMarkerRequests(row.value.marker_results),
    };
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
  /**
   * The target's observations with these ids, or every counted one under these intents (one
   * the triager dismissed is not an observation to anybody), oldest first.
   */
  const observationsOfTarget = (
    targetId: string,
    by:
      | { readonly ids: readonly string[] }
      | { readonly intents: readonly string[] },
  ) => {
    const wanted = "ids" in by ? by.ids : by.intents;
    return wanted.length === 0
      ? Effect.succeed([] as (typeof ObservationRow.Type)[])
      : SqlSchema.findAll({
          Request: Schema.Void,
          Result: ObservationRow,
          execute: () =>
            sql`SELECT o.id AS id, goals.id AS goal_id, goals.title AS goal_title,
                       (goals.ended_at IS NOT NULL) AS goal_ended, o.intent_id AS intent_id,
                       o.outcome AS outcome, o.result_line AS result_line,
                       o.tested_claim AS tested_claim
                  FROM ${"ids" in by ? sql`observations` : sql`counted_observations`} AS o
                  JOIN intents ON intents.id = o.intent_id
                  JOIN goals ON goals.id = intents.goal_id
                 WHERE o.target_id = ${targetId}
                   AND ${"ids" in by ? sql`o.id` : sql`o.intent_id`} IN ${sql.in(wanted)}
                 ORDER BY o.sequence`,
        })(undefined);
  };
  const observationView = (
    row: typeof ObservationRow.Type,
  ): FindingObservationView => ({
    observationId: row.id,
    goalId: row.goal_id,
    goalTitle: row.goal_title,
    goalEnded: row.goal_ended === 1,
    intentId: row.intent_id,
    outcome: row.outcome,
    line: findingOneLine(row.result_line ?? row.tested_claim, 300),
  });

  const BuiltOnRow = Schema.Struct({
    id: Schema.String,
    question: Schema.String,
    status: Schema.String,
    goal_id: Schema.String,
    goal_title: Schema.String,
    goal_status: GoalStatus,
    goal_ended_at: Schema.NullOr(Schema.Finite),
    /** Its place among the finding intent's links; null for one it was not linked to. */
    position: Schema.NullOr(Schema.Int),
  });
  /**
   * The intents a finding builds on (A14 P1/P8): the exploration intents its finding intent
   * was linked to when it was created, in that order, then the intents in `reached`.
   */
  const builtOnRows = (findingIntentId: string, reached: readonly string[]) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: BuiltOnRow,
      execute: () =>
        sql`SELECT intents.id AS id, intents.question AS question,
                   intents.status AS status, goals.id AS goal_id,
                   goals.title AS goal_title, goals.status AS goal_status,
                   goals.ended_at AS goal_ended_at, links.position AS position
              FROM intents
              JOIN goals ON goals.id = intents.goal_id
              LEFT JOIN finding_intent_links AS links
                ON links.exploration_intent_id = intents.id
               AND links.finding_intent_id = ${findingIntentId}
             WHERE intents.id <> ${findingIntentId}
               AND (links.position IS NOT NULL
                    OR ${reached.length === 0 ? sql`0` : sql`intents.id IN ${sql.in(reached)}`})
             ORDER BY links.position IS NULL, links.position, intents.created_at, intents.id`,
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
    const named = yield* query(
      observationsOfTarget(targetId, { ids: shown.observationIds }),
    );
    const byId = new Map(
      named.map((each) => [each.id, observationView(each)] as const),
    );
    const observations = shown.observationIds.flatMap(
      (id) => byId.get(id) ?? [],
    );
    const builtOn = yield* query(
      builtOnRows(row.source_intent_id, [
        ...new Set(observations.map((each) => each.intentId)),
      ]),
    );
    const ofLinked = (yield* query(
      observationsOfTarget(targetId, {
        intents: builtOn.flatMap((each) =>
          each.position === null ? [] : [each.id],
        ),
      }),
    )).map(observationView);
    // Who accepted it (F6b-2, A14 P2): the submission it came from, when it came through
    // the pipeline — the reviewer, or the operator without a review.
    const source = yield* findingProofs(targetId, findingId);
    const acceptedBy =
      source?.decidedBy === "operator"
        ? ("operator" as const)
        : source?.decidedBy === "reviewer"
          ? ("reviewer" as const)
          : undefined;
    const reportView: FindingReportView | null = Option.isNone(report)
      ? null
      : {
          sourceRevision: report.value.source_revision,
          content: report.value.content,
          reviewNotes: report.value.review_notes,
          needsOperator: report.value.needs_operator === 1,
          createdAt: report.value.created_at,
          ...(source?.reportId == null ? {} : { reportId: source.reportId }),
          ...(acceptedBy === undefined ? {} : { acceptedBy }),
          // The identity requests the accepted report cites (encv R1-n2), as its review
          // session showed them.
          ...(source === undefined || source.identities.length === 0
            ? {}
            : { identities: source.identities }),
        };
    const view: FindingDetailView = {
      finding: summaryOf(row),
      shown,
      history,
      report: reportView,
      // The row joins its intent, so the intent is always there: a finding's source intent
      // is never deleted, and it never moves to another goal.
      intent: {
        intentId: row.source_intent_id,
        goalId: row.source_goal_id,
        question: row.intent_question,
        status: row.intent_status,
        createdAt: row.intent_created_at,
        goalEndedAt: row.goal_ended_at,
      },
      markers: withMarkerIds(markers).map((marker): FindingMarkerView => {
        const result = results.get(marker.id);
        return {
          kind: marker.kind,
          text: marker.text,
          result: result?.result ?? null,
          note: result?.note ?? null,
          requestIds: source?.markerRequests.get(marker.id) ?? [],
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
      observations,
      builtOn: builtOn.map((each): FindingBuiltOnView => ({
        intentId: each.id,
        question: each.question,
        status: each.status,
        goalId: each.goal_id,
        goalTitle: each.goal_title,
        goalStatus: each.goal_status,
        goalEndedAt: each.goal_ended_at,
        linked: each.position !== null,
        observations: (each.position === null ? observations : ofLinked).filter(
          (observation) => observation.intentId === each.id,
        ),
      })),
    };
    return view;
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
                            WHERE round_stages.round_id = r.id
                              AND kind IN ('main', 'fallback')
                              AND harness_session_id IS NOT NULL
                            ORDER BY stage DESC LIMIT 1),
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
            `round ${writer.roundId} is not registered for this target and goal, so it may not update a finding; nothing was recorded. Only the main agent of a running round of this goal updates a finding: do not send it again from here, and leave the update to that round.`,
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
        // As empty observations are (F6a review 1, L6): a finding that rests on observations
        // cites the requests that show them.
        if (evidenceIds !== undefined && evidenceIds.length === 0)
          return yield* refused(
            "invalid",
            "evidence_ids is empty, so nothing was recorded: a finding cites at least one proxy request its observations cite. Leave evidence_ids out to keep the ones it has, or send the whole list it should cite.",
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
        if (evidenceIds !== undefined) {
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
          !sameIds(next.observationIds, decodeList(current.observation_ids)) ||
          !sameIds(next.evidenceIds, decodeList(current.evidence_ids));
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
    findingProofs,
    updateFinding,
    withdrawFinding,
    recordReport,
  };
});

export type FindingOperations = Effect.Success<
  ReturnType<typeof makeFindingOperations>
>;
