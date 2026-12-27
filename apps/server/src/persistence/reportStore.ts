/**
 * A worker's reports on a finding intent and their review (`report_submissions`,
 * `report_runs`; migration `0054`, findings loop F6b-1), as the store reads and writes them.
 * Spread into {@link ObservationStore} like the findings and the triage, on the target's one
 * connection.
 *
 * ## The pipeline, as stored
 *
 *     received → triaging → reviewing → accepted | returned | dismissed
 *                    ↘          ↘
 *                     review_failed (the operator's: Re-run, Accept, Return)
 *
 * - {@link beginReport} is `submit_report`: one transaction that checks the worker's
 *   authority and every field, and writes the row `received`. The row is its own receipt:
 *   the same operation id with the same input answers the same report id.
 * - A **run** is one harness session checking one stage ({@link startReportRun}); its verdict
 *   is written onto it once, while it is open ({@link recordReportRunVerdict}), and
 *   {@link settleReportRun} moves the report by it, after the run is closed. A run that gave
 *   no verdict counts as a failure of its stage; the {@link MAX_REPORT_STAGE_FAILURES}th
 *   fails the review, and so does a triager that could not check (`couldnt_check`) or a
 *   check that could not be run at all ({@link failReportStage}).
 * - **Acceptance** stores revision 1 of a finding and its report in the transaction that
 *   accepts — the reviewer's verdict, the operator's Accept, or the
 *   {@link MAX_REPORT_RETURNS}th return, accepted and flagged *needs your attention*. Its
 *   proofs are copied afterwards, outside any transaction, by the review service: the
 *   finding's `proofs_folder` is recorded here with `proofs_copied_at` null, which reads
 *   *proofs missing* until {@link markProofsCopied}.
 *
 * Counts are kept per worker session — the attempt that opened it, `session_attempt_id` —
 * so a Resume, which reopens the session under a new attempt, carries them on.
 *
 * Every write is one transaction with its event, and none does harness or filesystem work.
 */
import {
  MAX_REPORT_DISMISSALS,
  MAX_REPORT_RETURNS,
  MAX_REPORT_STAGE_FAILURES,
  MAX_TRIAGE_REASON_CHARS,
  REPORT_BODY_MAX_CHARS,
  REPORT_MAX_PROOFS,
  REPORT_SHORT_FIELD_MAX_CHARS,
  REVIEW_NOTES_MAX_CHARS,
  type CitedIdentity,
  identityGaps,
  markedAccount,
  reportNoIdentityRequestRefusal,
  type ReportMarkerResult,
  type ReportOperatorDecision,
  type ReportReviewFailedView,
  type ReportStage,
  type ReportState,
  withMarkerIds,
} from "@bit/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { INTENT_WORKER_PARKED_SQL } from "./parked";
import { DatabaseError, asDatabaseError } from "./sql";
import { UNCHECKED_OBSERVATION_SQL } from "./unchecked";
import type { AttemptCaller, MutationError, StoredRowError } from "./store";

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

/**
 * A report write this store declined, in words the caller can act on. Every detail says
 * what was wrong, that nothing was recorded, and what to do instead.
 *
 * - `conflict` — an `operation_id` reused with different input;
 * - `invalid` — a field the report cannot take as it is;
 * - `not_finding` — the attempt's intent is not a finding intent;
 * - `in_flight` — a report of this intent is still under review;
 * - `already_accepted` — this worker's report was accepted already;
 * - `dismissed_out` — the third dismissal came: the worker ends inconclusive;
 * - `not_found` — no such report or run;
 * - `not_waiting` — the report is not where the call needs it;
 * - `busy` — a check of the report is already running;
 * - `run_closed` — the run has ended, and takes no verdict.
 */
export class ReportRefused extends Schema.TaggedError<ReportRefused>()(
  "ReportRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "invalid",
      "not_finding",
      "in_flight",
      "already_accepted",
      "dismissed_out",
      "not_found",
      "not_waiting",
      "busy",
      "run_closed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** The worker's `submit_report`, as the tool decoded it. */
export interface ReportSubmitInput {
  readonly operationId: string;
  readonly claim: string;
  readonly impact: string;
  readonly limitations: string;
  readonly markerResults: readonly ReportMarkerResult[];
  readonly citedRequests: readonly string[];
  readonly reportBody: string;
  /** As the worker gave them, relative to its attempt folder. */
  readonly proofPaths: readonly string[];
}

/** What the tool prepared before the transaction: the id, and the proofs' snapshot. */
export interface ReportPrepared {
  readonly reportId: string;
  /** The folder bit copied the proofs into, which it owns. */
  readonly snapshotFolder: string;
  /** The proofs' names inside {@link snapshotFolder}, in the order given. */
  readonly proofFiles: readonly string[];
  readonly harnessSessionId: string | null;
}

/** `submit_report`'s answer. */
export interface ReportReceipt {
  readonly reportId: string;
  readonly state: "received";
  readonly replayed: boolean;
}

/** Who settled a report. */
export type ReportDecider = "triager" | "reviewer" | "operator";

/** The verdicts a run may give: the triager's three, the reviewer's two. */
export type ReportRunVerdict =
  "valid" | "dismissed" | "couldnt_check" | "accepted" | "returned";

const TRIAGE_VERDICTS: readonly ReportRunVerdict[] = [
  "valid",
  "dismissed",
  "couldnt_check",
];
const REVIEW_VERDICTS: readonly ReportRunVerdict[] = ["accepted", "returned"];

/** The verdicts a stage's run may give. */
export const stageVerdicts = (
  stage: ReportStage,
): readonly ReportRunVerdict[] =>
  stage === "triage" ? TRIAGE_VERDICTS : REVIEW_VERDICTS;

/** One run of a stage on a report, as stored. */
export interface StoredReportRun {
  readonly runId: string;
  readonly reportId: string;
  readonly targetId: string;
  readonly stage: ReportStage;
  readonly number: number;
  readonly trigger: ReportRunTrigger;
  readonly definitionId: string | null;
  readonly harnessSessionId: string | null;
  readonly instanceId: string | null;
  readonly driver: string | null;
  /**
   * What the session ran with: its role's `ROLE_PERMISSIONS` entry on its driver, recorded
   * at its start (Follow-ups L, migration 0058). Null for a run from before the column.
   */
  readonly permissions: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly model: string | null;
  readonly thinking: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly verdict: ReportRunVerdict | null;
  readonly cause: string | null;
  readonly reason: string | null;
}

/**
 * Why a run was started: the submission, a retry after a failed run, a restart, the operator,
 * or the one more try before the report is marked unchecked in a goal in YOLO mode.
 */
export type ReportRunTrigger =
  "submit" | "retry" | "restart" | "operator" | "yolo";

/** One report, as stored. */
export interface StoredReport {
  readonly reportId: string;
  readonly targetId: string;
  readonly goalId: string;
  readonly intentId: string;
  readonly attemptId: string;
  /** The attempt that opened the worker's session: what the counts are kept under. */
  readonly sessionAttemptId: string;
  readonly harnessSessionId: string | null;
  readonly operationId: string;
  readonly claim: string;
  readonly impact: string;
  readonly limitations: string;
  readonly markerResults: readonly ReportMarkerResult[];
  readonly citedRequests: readonly string[];
  /** Which cited requests are identity requests, and for whom (Follow-ups M). */
  readonly identities: readonly CitedIdentity[];
  readonly body: string;
  readonly proofFiles: readonly string[];
  readonly snapshotFolder: string;
  readonly state: ReportState;
  readonly stage: ReportStage;
  readonly stageFailures: number;
  readonly failure: string | null;
  readonly verdictReason: string | null;
  readonly decidedBy: ReportDecider | null;
  readonly needsOperator: boolean;
  readonly findingId: string | null;
  readonly settledAt: number | null;
  readonly toldAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Since when bit has given up checking it (round yolo1), while its review failed; else null. */
  readonly uncheckedAt: number | null;
}

/** What the count reads of a report: nothing but where it stands and whose it is. */
export type CountedReport = Pick<
  StoredReport,
  | "reportId"
  | "sessionAttemptId"
  | "state"
  | "decidedBy"
  | "needsOperator"
  | "createdAt"
>;

/** A report's place among the ones its worker session had sent back. */
export interface SentBackCount {
  /** Which return, or which dismissal, of its worker session it was, from 1. */
  readonly count: number;
  /** How many of that kind its session has had in all. */
  readonly ofSession: number;
}

/**
 * A return the **reviewer** made: one of the {@link MAX_REPORT_RETURNS} a worker session
 * gets. The last of them is stored accepted and flagged for the operator, and is a return
 * all the same. An operator's Return is not one (F6b-2 review 1, n5): it is the operator's
 * own decision on a report whose check failed, and it uses up none of the reviewer's three.
 */
export const isReviewerReturn = (
  report: Pick<CountedReport, "state" | "decidedBy" | "needsOperator">,
): boolean =>
  (report.state === "returned" && report.decidedBy !== "operator") ||
  (report.state === "accepted" && report.needsOperator);

/**
 * **The one count** (F6b-2 review 1, L3, n5): which return or which dismissal of its worker
 * session each report was, by report id. A report that was neither has no entry.
 *
 * Everything that says "2 of 3" reads it from here — `await_report_verdict`'s answer, the
 * goal page's records, the check-session list and the opened check session — and the rule
 * that stores the last return accepted counts with {@link isReviewerReturn} too, so none of
 * them can drift from another. Counted per **worker session** (`sessionAttemptId`: a
 * session reopened under a new attempt counts on), oldest first by submission.
 */
export const sentBackCounts = (
  reports: readonly CountedReport[],
): ReadonlyMap<string, SentBackCount> => {
  const oldestFirst = [...reports].sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      (a.reportId < b.reportId ? -1 : a.reportId > b.reportId ? 1 : 0),
  );
  const totals = new Map<string, number>();
  const placed: { reportId: string; key: string; count: number }[] = [];
  for (const report of oldestFirst) {
    const kind = isReviewerReturn(report)
      ? "return"
      : report.state === "dismissed"
        ? "dismissal"
        : undefined;
    if (kind === undefined) continue;
    const key = `${kind} ${report.sessionAttemptId}`;
    const count = (totals.get(key) ?? 0) + 1;
    totals.set(key, count);
    placed.push({ reportId: report.reportId, key, count });
  }
  return new Map(
    placed.map((each) => [
      each.reportId,
      { count: each.count, ofSession: totals.get(each.key) ?? each.count },
    ]),
  );
};

/** Where a report stands after a run is settled or a decision taken. */
export interface ReportMove {
  readonly reportId: string;
  readonly state: ReportState;
  readonly stage: ReportStage;
  /** The finding acceptance stored, when this move accepted the report. */
  readonly findingId: string | null;
  /** Whether the move left the report a stage to run: a fresh session is due. */
  readonly runAgain: boolean;
  /** Whether this call moved the report at all: false when it was already past the run. */
  readonly moved: boolean;
}

/** A finding whose proofs have not been copied into its folder yet. */
export interface FindingProofsDue {
  readonly findingId: string;
  readonly reportId: string;
  readonly proofsFolder: string;
  readonly snapshotFolder: string;
  readonly proofFiles: readonly string[];
}

/** What a reviewer is told beside the report: the intent's claim, its markers, earlier returns. */
export interface ReportReviewContext {
  readonly intentClaim: string;
  /** Marker id → its text. */
  readonly markers: ReadonlyMap<string, string>;
  /** The notes of this worker's earlier returned reports, oldest first. */
  readonly earlierReturns: readonly string[];
}

/** A report the worker has not been answered yet, for its resume header and its hand-off. */
export interface PendingReport {
  readonly reportId: string;
  /** Whether a verdict is in: the worker only has to collect it. */
  readonly decided: boolean;
}

/** A verdict's wake as the goal page reads it (findings loop F6c): delivered or still owed. */
export interface ReportWake {
  readonly reportId: string;
  readonly verdict: "accepted" | "returned" | "dismissed";
  /** The attempt whose worker got it, or null while it is owed. */
  readonly deliveredTo: string | null;
  readonly deliveredBy: "await" | "wake" | "fresh" | null;
}

/** A verdict bit owes a worker (findings loop F6c, `report_wakes`). */
export interface OwedWake {
  readonly reportId: string;
  readonly targetId: string;
  readonly intentId: string;
  readonly goalId: string;
  /** The attempt owed it when the verdict landed: the parked one, else the submitter. */
  readonly attemptId: string;
  readonly verdict: "accepted" | "returned" | "dismissed";
  readonly createdAt: number;
}

/** The text a run reads when the server stopped while it ran. */
export const REPORT_RUN_STOPPED_BY_SERVER =
  "The server stopped while the check ran.";

/** The states a report is with bit or the operator in. */
const IN_FLIGHT: readonly ReportState[] = [
  "received",
  "triaging",
  "reviewing",
  "review_failed",
];
/** The states a stage runs in. */
const RUNNING: readonly ReportState[] = ["received", "triaging", "reviewing"];

const dbFailure =
  (operation: "query" | "transaction") =>
  (error: unknown): DatabaseError =>
    error instanceof DatabaseError
      ? error
      : (error as { _tag?: string })._tag === "SqlError"
        ? asDatabaseError(operation)(error as never)
        : new DatabaseError({
            operation,
            reason: "a report record could not be read or written",
            cause: error,
          });

const hashOf = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

const StringList = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeList = (value: string): readonly string[] => {
  const decoded = Schema.decodeUnknownOption(StringList)(value);
  return Option.isSome(decoded) ? decoded.value : [];
};

const IdentitiesJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      caidoId: Schema.String,
      actorId: Schema.String,
      account: Schema.NullOr(Schema.String),
    }),
  ),
);
/** A report's identities column; null (a report from before 0059) or unreadable is none. */
export const decodeIdentities = (
  value: string | null,
): readonly CitedIdentity[] => {
  if (value === null) return [];
  const decoded = Schema.decodeUnknownOption(IdentitiesJson)(value);
  return Option.isSome(decoded) ? decoded.value : [];
};

/** The actors of an observation's stored cases: id and account, nothing else. */
const casesActors = (
  cases: string | null,
): readonly { readonly id: string; readonly account: string | null }[] => {
  if (cases === null) return [];
  try {
    const parsed: unknown = JSON.parse(cases);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((each: unknown) => {
      const actors = (each as { actors?: unknown } | null)?.actors;
      return Array.isArray(actors)
        ? actors.flatMap((actor: unknown) => {
            const { id, account } = (actor ?? {}) as {
              id?: unknown;
              account?: unknown;
            };
            return typeof id === "string"
              ? [{ id, account: typeof account === "string" ? account : null }]
              : [];
          })
        : [];
    });
  } catch {
    return [];
  }
};

const MarkerResultsJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      marker: Schema.String,
      result: Schema.Literals(["observed", "not_observed", "not_checked"]),
      requestIds: Schema.Array(Schema.String),
      note: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeMarkerResults = (value: string): readonly ReportMarkerResult[] => {
  const decoded = Schema.decodeUnknownOption(MarkerResultsJson)(value);
  return Option.isSome(decoded) ? decoded.value : [];
};

/** A text cut to what a row holds; null when blank. */
const clipped = (value: string | null | undefined, max: number) => {
  const text = (value ?? "").trim();
  return text === "" ? null : text.slice(0, max);
};

/** The same list, in the same order, without repeats or blanks. */
const distinct = (ids: readonly string[]): string[] => [
  ...new Set(ids.map((id) => id.trim()).filter((id) => id !== "")),
];

interface ReportRow {
  readonly id: string;
  readonly target_id: string;
  readonly goal_id: string;
  readonly intent_id: string;
  readonly attempt_id: string;
  readonly session_attempt_id: string;
  readonly harness_session_id: string | null;
  readonly operation_id: string;
  readonly request_hash: string;
  readonly claim: string;
  readonly impact: string;
  readonly limitations: string;
  readonly marker_results: string;
  readonly cited_requests: string;
  readonly identities: string | null;
  readonly body: string;
  readonly proof_files: string;
  readonly snapshot_folder: string;
  readonly state: ReportState;
  readonly stage: ReportStage;
  readonly stage_failures: number;
  readonly failure: string | null;
  readonly verdict_reason: string | null;
  readonly decided_by: ReportDecider | null;
  readonly needs_operator: number;
  readonly finding_id: string | null;
  readonly settled_at: number | null;
  readonly told_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly unchecked_at: number | null;
}

const reportOf = (row: ReportRow): StoredReport => ({
  reportId: row.id,
  targetId: row.target_id,
  goalId: row.goal_id,
  intentId: row.intent_id,
  attemptId: row.attempt_id,
  sessionAttemptId: row.session_attempt_id,
  harnessSessionId: row.harness_session_id,
  operationId: row.operation_id,
  claim: row.claim,
  impact: row.impact,
  limitations: row.limitations,
  markerResults: decodeMarkerResults(row.marker_results),
  citedRequests: decodeList(row.cited_requests),
  identities: decodeIdentities(row.identities),
  body: row.body,
  proofFiles: decodeList(row.proof_files),
  snapshotFolder: row.snapshot_folder,
  state: row.state,
  stage: row.stage,
  stageFailures: Number(row.stage_failures),
  failure: row.failure,
  verdictReason: row.verdict_reason,
  decidedBy: row.decided_by,
  needsOperator: Number(row.needs_operator) === 1,
  findingId: row.finding_id,
  settledAt: row.settled_at,
  toldAt: row.told_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  uncheckedAt: row.state === "review_failed" ? row.unchecked_at : null,
});

interface RunRow {
  readonly id: string;
  readonly report_id: string;
  readonly target_id: string;
  readonly stage: ReportStage;
  readonly number: number;
  readonly trigger: ReportRunTrigger;
  readonly definition_id: string | null;
  readonly harness_session_id: string | null;
  readonly harness_instance_id: string | null;
  readonly driver: string | null;
  readonly permissions: string | null;
  readonly provider_id: string | null;
  readonly model_id: string | null;
  readonly model: string | null;
  readonly thinking: string | null;
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly verdict: ReportRunVerdict | null;
  readonly cause: string | null;
  readonly reason: string | null;
}

const runOf = (row: RunRow): StoredReportRun => ({
  runId: row.id,
  reportId: row.report_id,
  targetId: row.target_id,
  stage: row.stage,
  number: Number(row.number),
  trigger: row.trigger,
  definitionId: row.definition_id,
  harnessSessionId: row.harness_session_id,
  instanceId: row.harness_instance_id,
  driver: row.driver,
  permissions: row.permissions ?? null,
  providerId: row.provider_id,
  modelId: row.model_id,
  model: row.model,
  thinking: row.thinking,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  verdict: row.verdict,
  cause: row.cause,
  reason: row.reason,
});

/** The key a submission's receipt is kept under. */
export const reportOperationKey = (
  callerScope: string,
  operationId: string,
): string => `${callerScope}:submit_report:${operationId}`;

/** The hash a submission is compared by: its input, as the worker sent it. */
export const reportRequestHash = (input: ReportSubmitInput): string =>
  hashOf({
    claim: input.claim,
    impact: input.impact,
    limitations: input.limitations,
    markerResults: input.markerResults,
    citedRequests: input.citedRequests,
    reportBody: input.reportBody,
    proofPaths: input.proofPaths,
  });

/** What a refused submission's detail ends with. */
const NOT_RECORDED = "Nothing was recorded";

/**
 * The problems of a report's own fields, before anything is read: blank or overlong
 * fields, no cited request, too many proofs. `undefined` when there are none.
 */
export const reportFieldProblem = (
  input: ReportSubmitInput,
): string | undefined => {
  for (const [name, value] of [
    ["claim", input.claim],
    ["impact", input.impact],
    ["limitations", input.limitations],
  ] as const) {
    if (value.trim() === "")
      return `${name} is empty: say it in a sentence or two. ${NOT_RECORDED}: submit again with it under a new operation_id`;
    if (value.length > REPORT_SHORT_FIELD_MAX_CHARS)
      return `${name} is ${String(value.length)} characters, over the ${String(REPORT_SHORT_FIELD_MAX_CHARS)} a short field takes: say it in a sentence or two and put the detail in report_body. ${NOT_RECORDED}`;
  }
  if (input.reportBody.trim() === "")
    return `report_body is empty: write the report — what you did, step by step, naming each request and each proof file. ${NOT_RECORDED}`;
  if (input.reportBody.length > REPORT_BODY_MAX_CHARS)
    return `report_body is ${String(input.reportBody.length)} characters, over the ${String(REPORT_BODY_MAX_CHARS)} it takes: shorten it and leave the raw requests and responses in the proof files. ${NOT_RECORDED}`;
  if (distinct(input.citedRequests).length === 0)
    return `cited_requests is empty: a report rests on the stored requests that show the claim. Give their Caido ids. ${NOT_RECORDED}`;
  if (input.proofPaths.length > REPORT_MAX_PROOFS)
    return `proof_paths names ${String(input.proofPaths.length)} files, over the ${String(REPORT_MAX_PROOFS)} a report takes: keep the ones that show the claim. ${NOT_RECORDED}`;
  return undefined;
};

export const makeReportOperations = Effect.fnUntraced(function* (deps: {
  readonly appendEvent: AppendEvent;
  /** The worker's write authority over its attempt: refused when it no longer holds it. */
  readonly checkAttemptAuthority: (
    caller: AttemptCaller,
  ) => Effect.Effect<unknown, MutationError | StoredRowError | DatabaseError>;
  /** Every attempt of one worker session, the given one first. Transaction-local. */
  readonly sessionAttempts: (
    attemptId: string,
  ) => Effect.Effect<readonly string[], DatabaseError>;
}) {
  const sql = yield* SqlClient.SqlClient;
  /** "This intent's worker is parked now" (`parked.ts`), over a row of `intents`. */
  const PARKED = sql.literal(INTENT_WORKER_PARKED_SQL);

  const query = <A>(
    effect: Effect.Effect<A, unknown>,
  ): Effect.Effect<A, DatabaseError> =>
    effect.pipe(Effect.mapError(dbFailure("query")));
  /**
   * A transaction's failures, as this store's callers read them: its refusal, the worker's
   * authority check's, or the database. Stated rather than extracted from the body's union,
   * which TypeScript reduced to the database alone and left callers nothing to narrow.
   */
  type TxFailure =
    DatabaseError | ReportRefused | MutationError | StoredRowError;
  const inTx = <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, TxFailure> =>
    effect.pipe(
      Effect.mapError((error): TxFailure => {
        if (error instanceof ReportRefused) return error;
        const tag = (error as { _tag?: string } | null)?._tag;
        if (tag === "MutationError" || tag === "StoredRowError")
          return error as MutationError | StoredRowError;
        return dbFailure("transaction")(error);
      }),
    );
  const transaction = <A, E>(effect: Effect.Effect<A, E>) =>
    inTx(sql.withTransaction(effect));

  const refuse = (reason: ReportRefused["reason"], detail: string) =>
    new ReportRefused({ reason, detail });

  /* ── Reads ─────────────────────────────────────────────────────────────── */

  const rowOf = (reportId: string) =>
    sql<ReportRow>`SELECT * FROM report_submissions WHERE id = ${reportId}`;

  /** One report, or `undefined`. */
  const report = Effect.fn("ObservationStore.report")(function* (
    reportId: string,
  ) {
    const rows = yield* query(rowOf(reportId));
    return rows[0] === undefined ? undefined : reportOf(rows[0]);
  });

  /** A report's runs, oldest first. */
  const reportRuns = Effect.fn("ObservationStore.reportRuns")(function* (
    reportId: string,
  ) {
    const rows = yield* query(
      sql<RunRow>`SELECT * FROM report_runs WHERE report_id = ${reportId}
          ORDER BY started_at, stage, number`,
    );
    return rows.map(runOf);
  });

  /**
   * Every run on a target's reports, newest first and bounded: each a check session of its
   * own on Agent sessions (findings loop F6b-2, A7 E9), with what its row says beside it —
   * where the report stands now, how many runs its stage has had, and which return or
   * dismissal of its worker session the report was ({@link sentBackCounts}, as everything
   * else counts it).
   */
  const reportRunsOfTarget = Effect.fn("ObservationStore.reportRunsOfTarget")(
    function* (targetId: string, limit: number) {
      const rows = yield* query(
        sql<
          RunRow & {
            readonly report_attempt_id: string;
            readonly report_intent_id: string;
            readonly report_goal_id: string;
            readonly report_state: ReportState;
            readonly report_unchecked_at: number | null;
            readonly report_finding_id: string | null;
            readonly stage_runs: number;
          }
        >`SELECT report_runs.*,
              r.attempt_id AS report_attempt_id,
              r.intent_id AS report_intent_id,
              r.goal_id AS report_goal_id,
              r.state AS report_state,
              r.unchecked_at AS report_unchecked_at,
              r.finding_id AS report_finding_id,
              (SELECT COUNT(*) FROM report_runs AS o
                WHERE o.report_id = report_runs.report_id
                  AND o.stage = report_runs.stage) AS stage_runs
            FROM report_runs
            INNER JOIN report_submissions AS r ON r.id = report_runs.report_id
            WHERE report_runs.target_id = ${targetId}
            ORDER BY report_runs.started_at DESC, report_runs.id DESC
            LIMIT ${limit}`,
      );
      // The target's reports, as thin as the count needs them: a run's report may be any
      // of its session's, and the count is over the whole session.
      const counted = yield* query(
        sql<{
          readonly id: string;
          readonly session_attempt_id: string;
          readonly state: ReportState;
          readonly decided_by: ReportDecider | null;
          readonly needs_operator: number;
          readonly created_at: number;
        }>`SELECT id, session_attempt_id, state, decided_by, needs_operator, created_at
            FROM report_submissions WHERE target_id = ${targetId}`,
      );
      const counts = sentBackCounts(
        counted.map((row) => ({
          reportId: row.id,
          sessionAttemptId: row.session_attempt_id,
          state: row.state,
          decidedBy: row.decided_by,
          needsOperator: Number(row.needs_operator) === 1,
          createdAt: row.created_at,
        })),
      );
      return rows.map((row) => ({
        run: runOf(row),
        attemptId: row.report_attempt_id,
        intentId: row.report_intent_id,
        goalId: row.report_goal_id,
        reportState: row.report_state,
        unchecked: row.report_unchecked_at !== null,
        findingId: row.report_finding_id,
        runs: Number(row.stage_runs),
        // Which return or dismissal the report was; null for one that was neither. A last
        // return is stored accepted (flagged for the operator) and is still that return.
        count: counts.get(row.report_id)?.count ?? null,
      }));
    },
  );

  /** One run, or `undefined`. */
  const reportRun = Effect.fn("ObservationStore.reportRun")(function* (
    runId: string,
  ) {
    const rows = yield* query(
      sql<RunRow>`SELECT * FROM report_runs WHERE id = ${runId}`,
    );
    return rows[0] === undefined ? undefined : runOf(rows[0]);
  });

  /** The receipt a submission under this caller and operation id already has. */
  const reportReceipt = Effect.fn("ObservationStore.reportReceipt")(function* (
    callerScope: string,
    operationId: string,
  ) {
    const rows = yield* query(
      sql<{
        id: string;
        request_hash: string;
      }>`SELECT id, request_hash FROM report_submissions
          WHERE operation_key = ${reportOperationKey(callerScope, operationId)}`,
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : { reportId: row.id, requestHash: row.request_hash };
  });

  /** The target's reports a stage runs on: what a restart and a poll pick up. */
  const reportsInFlight = Effect.fn("ObservationStore.reportsInFlight")(
    function* (targetId: string) {
      const rows = yield* query(
        sql<ReportRow>`SELECT * FROM report_submissions
            WHERE target_id = ${targetId} AND state IN ${sql.in(RUNNING)}
            ORDER BY created_at, id`,
      );
      return rows.map(reportOf);
    },
  );

  /** An intent's reports still with bit or the operator, oldest first. */
  const unsettledReportsOfIntent = Effect.fn(
    "ObservationStore.unsettledReportsOfIntent",
  )(function* (intentId: string) {
    const rows = yield* query(
      sql<ReportRow>`SELECT * FROM report_submissions
          WHERE intent_id = ${intentId} AND state IN ${sql.in(IN_FLIGHT)}
          ORDER BY created_at, id`,
    );
    return rows.map(reportOf);
  });

  /** A goal's reports, oldest first: what its intents' views carry (F6b-2). */
  const reportsOfGoal = Effect.fn("ObservationStore.reportsOfGoal")(function* (
    goalId: string,
  ) {
    const rows = yield* query(
      sql<ReportRow>`SELECT * FROM report_submissions
          WHERE goal_id = ${goalId} ORDER BY created_at, id`,
    );
    return rows.map(reportOf);
  });

  /** An intent's reports, oldest first. */
  const reportsOfIntent = Effect.fn("ObservationStore.reportsOfIntent")(
    function* (intentId: string) {
      const rows = yield* query(
        sql<ReportRow>`SELECT * FROM report_submissions
            WHERE intent_id = ${intentId} ORDER BY created_at, id`,
      );
      return rows.map(reportOf);
    },
  );

  /**
   * The reports waiting for the operator because their review failed: the target's, or
   * one goal's. Oldest first.
   */
  const reviewFailedReports = Effect.fn("ObservationStore.reviewFailedReports")(
    function* (targetId: string, goalId?: string) {
      const rows = yield* query(
        sql<ReportRow>`SELECT * FROM report_submissions
            WHERE target_id = ${targetId} AND state = 'review_failed'
              AND (${goalId ?? null} IS NULL OR goal_id = ${goalId ?? null})
            ORDER BY updated_at, id`,
      );
      const runs =
        rows.length === 0
          ? []
          : yield* query(
              sql<{
                report_id: string;
                stage: ReportStage;
                verdict: ReportRunVerdict | null;
                ended_at: number | null;
                cause: string | null;
                reason: string | null;
              }>`SELECT report_id, stage, verdict, ended_at, cause, reason FROM report_runs
                  WHERE report_id IN ${sql.in(rows.map((row) => row.id))}
                  ORDER BY started_at, number`,
            );
      return rows.map((row): ReportReviewFailedView => {
        const own = runs.filter(
          (run) => run.report_id === row.id && run.stage === row.stage,
        );
        const last = own.at(-1);
        return {
          reportId: row.id,
          goalId: row.goal_id,
          intentId: row.intent_id,
          attemptId: row.attempt_id,
          claim: row.claim,
          stage: row.stage,
          failure: row.failure ?? "",
          failureKind:
            last?.verdict === "couldnt_check"
              ? "couldnt_check"
              : Number(row.stage_failures) >= MAX_REPORT_STAGE_FAILURES
                ? "no_verdict"
                : "could_not_run",
          // Every one of them, the runs before a Re-run included (review 1, n11): the
          // card counts what failed, not only the last round.
          failedRuns: own
            // A run a server stop closed is not a failure (F6b-1 D5).
            .filter(
              (run) =>
                run.verdict === null &&
                run.ended_at !== null &&
                run.cause !== "stopped",
            )
            .map((run) => ({
              endedAt: run.ended_at ?? row.updated_at,
              reason: run.reason ?? "",
            })),
          failedAt: row.updated_at,
          submittedAt: row.created_at,
          ...(row.unchecked_at === null
            ? {}
            : { uncheckedAt: row.unchecked_at }),
        };
      });
    },
  );

  /**
   * The report a worker has not been answered yet, newest first across its session's
   * attempts: one still under review, or one settled that `await_report_verdict` never
   * answered. `undefined` when there is none. Its resume header and its hand-off read it.
   */
  const pendingReportOf = Effect.fn("ObservationStore.pendingReportOf")(
    function* (attemptId: string) {
      const chain = yield* query(deps.sessionAttempts(attemptId));
      const rows = yield* query(
        sql<{
          id: string;
          state: ReportState;
          told_at: number | null;
        }>`SELECT id, state, told_at FROM report_submissions
            WHERE attempt_id IN ${sql.in(chain)}
            ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      if (IN_FLIGHT.includes(row.state)) {
        const pending: PendingReport = { reportId: row.id, decided: false };
        return pending;
      }
      if (row.told_at === null) {
        const pending: PendingReport = { reportId: row.id, decided: true };
        return pending;
      }
      return undefined;
    },
  );

  /**
   * The accepted report an intent has not completed on yet, or `undefined`: what confirms
   * a finding intent when its chain's step runs (F6b-2 review 1, M2).
   *
   * Read across **every attempt of the intent**, not only the one that holds the claim.
   * A report can wait for the operator after its worker ended, and the operator may start
   * another run meanwhile: the Accept that follows stored a finding for the intent, and
   * the attempt that happens to hold the claim then is not the one that wrote the report.
   *
   * "Not completed on yet" is what keeps an earlier life of the intent out: a report
   * accepted before the intent's last `intent.completed` was counted by that completion,
   * and a Reopen starts over without it. A completion cannot fall between a report being
   * in flight and its acceptance being read here, because a report in flight holds the
   * intent open.
   */
  const acceptedReportOfIntent = Effect.fn(
    "ObservationStore.acceptedReportOfIntent",
  )(function* (intentId: string) {
    const rows = yield* query(
      sql<{
        id: string;
        attempt_id: string;
        finding_id: string | null;
      }>`SELECT id, attempt_id, finding_id FROM report_submissions
          WHERE intent_id = ${intentId} AND state = 'accepted'
            AND settled_at > COALESCE(
              (SELECT MAX(recorded_at) FROM events
                WHERE subject_id = ${intentId} AND kind = 'intent.completed'), 0)
          ORDER BY settled_at DESC, id DESC LIMIT 1`,
    );
    return rows[0] === undefined
      ? undefined
      : {
          reportId: rows[0].id,
          attemptId: rows[0].attempt_id,
          findingId: rows[0].finding_id,
        };
  });

  /** What a reviewer is told beside the report. */
  const reportReviewContext = Effect.fn("ObservationStore.reportReviewContext")(
    function* (reportId: string) {
      const rows = yield* query(rowOf(reportId));
      const row = rows[0];
      if (row === undefined) return undefined;
      const intent = yield* query(
        sql<{
          question: string;
        }>`SELECT question FROM intents WHERE id = ${row.intent_id}`,
      );
      const markers = yield* query(
        sql<{
          kind: "present" | "absent" | "negative_control";
          text: string;
        }>`SELECT kind, text FROM finding_intent_markers
            WHERE intent_id = ${row.intent_id} ORDER BY position`,
      );
      const returns = yield* query(
        sql<{
          verdict_reason: string | null;
        }>`SELECT verdict_reason FROM report_submissions
            WHERE session_attempt_id = ${row.session_attempt_id}
              AND state = 'returned' AND created_at <= ${row.created_at}
              AND id <> ${reportId}
            ORDER BY created_at, id`,
      );
      const context: ReportReviewContext = {
        intentClaim: intent[0]?.question ?? "",
        markers: new Map(
          withMarkerIds(markers).map(
            (marker) => [marker.id, marker.text] as const,
          ),
        ),
        earlierReturns: returns.flatMap((each) =>
          each.verdict_reason === null ? [] : [each.verdict_reason],
        ),
      };
      return context;
    },
  );

  /** Findings stored from a report whose proofs were not copied yet: what a restart retries. */
  const findingsMissingProofs = Effect.fn(
    "ObservationStore.findingsMissingProofs",
  )(function* (targetId: string) {
    const rows = yield* query(
      sql<{
        id: string;
        source_report_id: string;
        proofs_folder: string;
        snapshot_folder: string;
        proof_files: string;
      }>`SELECT f.id AS id, f.source_report_id AS source_report_id,
                f.proofs_folder AS proofs_folder,
                s.snapshot_folder AS snapshot_folder, s.proof_files AS proof_files
            FROM findings AS f
            JOIN report_submissions AS s ON s.id = f.source_report_id
           WHERE f.target_id = ${targetId} AND f.proofs_folder IS NOT NULL
             AND f.proofs_copied_at IS NULL
           ORDER BY f.number`,
    );
    return rows.map((row): FindingProofsDue => ({
      findingId: row.id,
      reportId: row.source_report_id,
      proofsFolder: row.proofs_folder,
      snapshotFolder: row.snapshot_folder,
      proofFiles: decodeList(row.proof_files),
    }));
  });

  /* ── submit_report ─────────────────────────────────────────────────────── */

  /**
   * A worker's report, `received`: checked in full and written in one transaction, with its
   * event. The same operation id with the same input answers the first receipt; with other
   * input it is a conflict. Refused, writing nothing, when:
   *
   * - the worker no longer holds its attempt (its authority check);
   * - the intent is not a finding intent;
   * - a field is blank or overlong ({@link reportFieldProblem});
   * - a marker result names a marker the intent does not declare, names one twice, misses
   *   one, shows no present marker observed, or names a request it does not cite;
   * - a cited request is not one the worker's observations stored;
   * - the worker recorded no counted positive observation;
   * - a report of the intent is still under review, this worker's report was accepted
   *   already, or {@link MAX_REPORT_DISMISSALS} were dismissed.
   */
  const beginReport = Effect.fn("ObservationStore.beginReport")(function* (
    caller: AttemptCaller,
    input: ReportSubmitInput,
    prepared: ReportPrepared,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const key = reportOperationKey(caller.callerScope, input.operationId);
    const requestHash = reportRequestHash(input);
    return yield* transaction(
      Effect.gen(function* () {
        const prior = yield* sql<{
          id: string;
          request_hash: string;
        }>`SELECT id, request_hash FROM report_submissions
            WHERE operation_key = ${key}`;
        if (prior[0] !== undefined) {
          if (prior[0].request_hash !== requestHash)
            return yield* refuse(
              "conflict",
              `operation_id '${input.operationId}' already submitted report ${prior[0].id} with other content. ${NOT_RECORDED}: to submit a changed report, use a new operation_id`,
            );
          const receipt: ReportReceipt = {
            reportId: prior[0].id,
            state: "received",
            replayed: true,
          };
          return receipt;
        }
        yield* deps.checkAttemptAuthority(caller);
        const intents = yield* sql<{
          goal_id: string;
          kind: string;
        }>`SELECT goal_id, kind FROM intents WHERE id = ${caller.intentId}`;
        const intent = intents[0];
        if (intent === undefined || intent.kind !== "finding")
          return yield* refuse(
            "not_finding",
            `intent ${caller.intentId} is not a finding intent, and only a finding intent takes a report. ${NOT_RECORDED}: end your attempt with end_attempt as your task says`,
          );
        const fieldProblem = reportFieldProblem(input);
        if (fieldProblem !== undefined)
          return yield* refuse("invalid", fieldProblem);

        const cited = distinct(input.citedRequests);
        const declared = withMarkerIds(
          yield* sql<{
            kind: "present" | "absent" | "negative_control";
            text: string;
          }>`SELECT kind, text FROM finding_intent_markers
              WHERE intent_id = ${caller.intentId} ORDER BY position`,
        );
        const markerProblem = reportMarkerProblem(
          input.markerResults,
          declared,
          cited,
        );
        if (markerProblem !== undefined)
          return yield* refuse("invalid", markerProblem);

        const chain = yield* deps.sessionAttempts(caller.attemptId);
        const sessionAttemptId = chain.at(-1) ?? caller.attemptId;
        const stored = yield* sql<{
          caido_id: string;
        }>`SELECT DISTINCT observation_requests.caido_id AS caido_id
            FROM observation_requests
            JOIN counted_observations AS o
              ON o.id = observation_requests.observation_id
           WHERE o.attempt_id IN ${sql.in(chain)}`;
        const storedIds = new Set(stored.map((row) => row.caido_id));
        const unknown = cited.filter((id) => !storedIds.has(id));
        if (unknown.length > 0)
          return yield* refuse(
            "invalid",
            `cited_requests names ${unknown.join(", ")}, which none of your observations cites. A report rests only on requests your observations stored${storedIds.size > 0 ? `: ${[...storedIds].join(", ")}` : ", and they cite none yet"}. ${NOT_RECORDED}: record the observation that cites the request first, or leave the id out`,
          );
        const positives = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM counted_observations
            WHERE attempt_id IN ${sql.in(chain)} AND outcome = 'positive'`;
        if (Number(positives[0]?.n ?? 0) === 0)
          return yield* refuse(
            "invalid",
            `a report confirms a positive observation, and you have recorded none that counts. ${NOT_RECORDED}: record the observation that shows the claim with record_observation first`,
          );
        /*
         * A session is tied by an identity request (Follow-ups M; operator, 2026-12-15).
         * A report cites only requests its observations cite, and each observation's
         * citations carry their marks, so the report's actors are those of the positives
         * whose cited requests it cites, and its identity requests are the marked requests
         * among the ones it cites. One rule with the observation's (`identityGaps`).
         */
        const evidence = yield* sql<{
          id: string;
          outcome: string;
          cases: string | null;
          caido_id: string;
          identifies: string | null;
        }>`SELECT o.id AS id, o.outcome AS outcome, o.cases AS cases,
              r.caido_id AS caido_id, r.identifies AS identifies
            FROM counted_observations AS o
            JOIN observation_requests AS r ON r.observation_id = o.id
           WHERE o.attempt_id IN ${sql.in(chain)}
           ORDER BY o.sequence, r.position`;
        const citedSet = new Set(cited);
        const dependsOn = new Set(
          evidence
            .filter(
              (row) => row.outcome === "positive" && citedSet.has(row.caido_id),
            )
            .map((row) => row.id),
        );
        const actorsOf = new Map(
          evidence.map((row) => [row.id, casesActors(row.cases)] as const),
        );
        const actors = [...dependsOn].flatMap((id) => actorsOf.get(id) ?? []);
        const marked: CitedIdentity[] = [];
        for (const row of evidence) {
          if (row.identifies === null) continue;
          if (
            marked.some(
              (mark) =>
                mark.caidoId === row.caido_id &&
                mark.actorId === row.identifies,
            )
          )
            continue;
          marked.push({
            caidoId: row.caido_id,
            actorId: row.identifies,
            account: markedAccount(actorsOf.get(row.id) ?? [], row.identifies),
          });
        }
        const identities = marked.filter((mark) => citedSet.has(mark.caidoId));
        const gaps = identityGaps(actors, identities);
        if (gaps.length > 0)
          return yield* refuse(
            "invalid",
            reportNoIdentityRequestRefusal(gaps, marked),
          );

        const inFlight = yield* sql<{
          id: string;
          state: ReportState;
        }>`SELECT id, state FROM report_submissions
            WHERE intent_id = ${caller.intentId} AND state IN ${sql.in(IN_FLIGHT)}
            ORDER BY created_at LIMIT 1`;
        if (inFlight[0] !== undefined)
          return yield* refuse(
            "in_flight",
            inFlight[0].state === "review_failed"
              ? `report ${inFlight[0].id} of this intent is waiting for the operator, whose review failed. ${NOT_RECORDED}: call await_report_verdict with report_id '${inFlight[0].id}' and wait for the decision`
              : `report ${inFlight[0].id} of this intent is still under review. ${NOT_RECORDED}: call await_report_verdict with report_id '${inFlight[0].id}' for its verdict before you submit again`,
          );
        /*
         * One accepted report per run of the intent, **whoever submitted it** (F6c; F6b-2
         * review 2, L1): the guard reads the intent, not this worker's session, so a second
         * worker on the intent cannot store a second finding for the one claim. "Per run"
         * as the chain's step reads it (`acceptedReportOfIntent`): an acceptance the intent
         * already completed on belongs to its earlier life, and a Reopen starts over.
         */
        const counts = yield* sql<{
          accepted: string | null;
          accepted_session: string | null;
          dismissed: number;
        }>`SELECT accepted.id AS accepted,
              accepted.session_attempt_id AS accepted_session,
              (SELECT COUNT(*) FROM report_submissions
                WHERE session_attempt_id = ${sessionAttemptId}
                  AND state = 'dismissed') AS dismissed
            FROM (SELECT 1) LEFT JOIN report_submissions AS accepted
              ON accepted.id = (SELECT id FROM report_submissions
                WHERE intent_id = ${caller.intentId} AND state = 'accepted'
                  AND settled_at > COALESCE(
                    (SELECT MAX(recorded_at) FROM events
                      WHERE subject_id = ${caller.intentId}
                        AND kind = 'intent.completed'), 0)
                ORDER BY settled_at DESC, id DESC LIMIT 1)`;
        const accepted = counts[0]?.accepted ?? null;
        if (accepted !== null)
          return yield* refuse(
            "already_accepted",
            counts[0]?.accepted_session === sessionAttemptId
              ? `your report ${accepted} was accepted and its finding stored. ${NOT_RECORDED}: end your attempt with end_attempt, verdict 'positive'`
              : `report ${accepted} of this intent, submitted by an earlier worker, was already accepted and its finding stored: the claim is confirmed. ${NOT_RECORDED}: end your attempt with end_attempt, verdict 'positive'`,
          );
        if (Number(counts[0]?.dismissed ?? 0) >= MAX_REPORT_DISMISSALS)
          return yield* refuse(
            "dismissed_out",
            `${String(MAX_REPORT_DISMISSALS)} of your reports were dismissed: the cited requests did not show what they claimed. ${NOT_RECORDED}: end your attempt with end_attempt, verdict 'inconclusive' and inconclusive_reason 'triage_dismissed'`,
          );

        yield* sql`INSERT INTO report_submissions (
            id, target_id, goal_id, intent_id, attempt_id, session_attempt_id,
            harness_session_id, operation_key, operation_id, caller_scope, request_hash,
            claim, impact, limitations, marker_results, cited_requests, identities, body,
            proof_files, snapshot_folder, state, stage, created_at, updated_at
          ) VALUES (
            ${prepared.reportId}, ${caller.targetId}, ${intent.goal_id},
            ${caller.intentId}, ${caller.attemptId}, ${sessionAttemptId},
            ${prepared.harnessSessionId}, ${key}, ${input.operationId},
            ${caller.callerScope}, ${requestHash}, ${input.claim.trim()},
            ${input.impact.trim()}, ${input.limitations.trim()},
            ${JSON.stringify(input.markerResults)}, ${JSON.stringify(cited)},
            ${JSON.stringify(identities)},
            ${input.reportBody}, ${JSON.stringify(prepared.proofFiles)},
            ${prepared.snapshotFolder}, 'received', 'triage', ${at}, ${at}
          )`;
        yield* deps.appendEvent({
          kind: "report.submitted",
          targetId: caller.targetId,
          callerScope: caller.callerScope,
          intentId: caller.intentId,
          attemptId: caller.attemptId,
          operation: "submit_report",
          operationId: input.operationId,
          subjectId: prepared.reportId,
          payload: {
            reportId: prepared.reportId,
            claim: input.claim.trim(),
            citedRequests: cited,
            proofFiles: prepared.proofFiles,
          },
          recordedAt: at,
        });
        const receipt: ReportReceipt = {
          reportId: prepared.reportId,
          state: "received",
          replayed: false,
        };
        return receipt;
      }),
    );
  });

  /* ── Runs ──────────────────────────────────────────────────────────────── */

  /** A report's event: one per move, with where it went. */
  const moveEvent = (
    row: ReportRow,
    kind: string,
    payload: Record<string, unknown>,
    at: number,
  ) =>
    deps.appendEvent({
      kind,
      targetId: row.target_id,
      callerScope: null,
      intentId: row.intent_id,
      attemptId: row.attempt_id,
      operation: "report_review",
      operationId: null,
      subjectId: row.id,
      payload: { reportId: row.id, ...payload },
      recordedAt: at,
    });

  /**
   * Opens a run of a stage on a report, numbered after the stage's earlier runs. A triage
   * run moves a `received` report to `triaging`. Refused when the report is not in that
   * stage, or a run of it is open.
   */
  const startReportRun = Effect.fn("ObservationStore.startReportRun")(
    function* (input: {
      readonly runId: string;
      readonly reportId: string;
      readonly stage: ReportStage;
      readonly trigger: ReportRunTrigger;
      readonly definitionId: string | null;
      readonly harnessSessionId: string | null;
      readonly instanceId: string | null;
      readonly driver: string | null;
      /** What the session is started with (Follow-ups L). Absent: null, read as before 0058. */
      readonly permissions?: string | null | undefined;
      readonly providerId: string | null;
      readonly modelId: string | null;
      readonly model: string | null;
      readonly thinking: string | null;
    }) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const row = (yield* rowOf(input.reportId))[0];
          if (row === undefined)
            return yield* refuse(
              "not_found",
              `no report ${input.reportId} is recorded`,
            );
          const inStage =
            input.stage === "triage"
              ? row.state === "received" || row.state === "triaging"
              : row.state === "reviewing";
          if (!inStage)
            return yield* refuse(
              "not_waiting",
              `report ${input.reportId} is ${row.state}: it has no ${input.stage} to run`,
            );
          const open = yield* sql<{ id: string }>`SELECT id FROM report_runs
              WHERE report_id = ${input.reportId} AND ended_at IS NULL`;
          if (open.length > 0)
            return yield* refuse(
              "busy",
              `a check of report ${input.reportId} is already running`,
            );
          const numbers = yield* sql<{
            n: number | null;
          }>`SELECT MAX(number) AS n FROM report_runs
              WHERE report_id = ${input.reportId} AND stage = ${input.stage}`;
          const number = Number(numbers[0]?.n ?? 0) + 1;
          yield* sql`INSERT INTO report_runs (
              id, report_id, target_id, stage, number, trigger, definition_id,
              harness_session_id, harness_instance_id, driver, permissions, provider_id,
              model_id, model, thinking, started_at
            ) VALUES (
              ${input.runId}, ${input.reportId}, ${row.target_id}, ${input.stage},
              ${number}, ${input.trigger}, ${input.definitionId},
              ${input.harnessSessionId}, ${input.instanceId}, ${input.driver},
              ${input.permissions ?? null}, ${input.providerId}, ${input.modelId},
              ${input.model}, ${input.thinking}, ${at}
            )`;
          if (row.state === "received") {
            yield* sql`UPDATE report_submissions
                SET state = 'triaging', updated_at = ${at}
                WHERE id = ${input.reportId}`;
            yield* moveEvent(row, "report.triaging", {}, at);
          }
          return { runId: input.runId, number, startedAt: at };
        }),
      );
    },
  );

  /** The session a run's harness actually opened, when it is not the one asked for. */
  const bindReportRunSession = Effect.fn(
    "ObservationStore.bindReportRunSession",
  )(function* (runId: string, harnessSessionId: string) {
    yield* query(
      sql`UPDATE report_runs SET harness_session_id = ${harnessSessionId}
          WHERE id = ${runId}`,
    );
  });

  /**
   * A checker's verdict, written onto its run: once, and only while the run is open, and
   * only a verdict of the run's stage. A second call is answered with the first verdict and
   * changes nothing. The report itself is moved by {@link settleReportRun}.
   */
  const recordReportRunVerdict = Effect.fn(
    "ObservationStore.recordReportRunVerdict",
  )(function* (input: {
    readonly runId: string;
    readonly reportId: string;
    readonly verdict: ReportRunVerdict;
    readonly reason: string;
    readonly cause: string | null;
  }) {
    return yield* transaction(
      Effect.gen(function* () {
        const runs = yield* sql<RunRow>`SELECT * FROM report_runs
            WHERE id = ${input.runId}`;
        const run = runs[0];
        if (run === undefined)
          return yield* refuse(
            "not_found",
            "this session's check is not recorded, so no verdict was taken",
          );
        if (input.reportId !== run.report_id)
          return yield* refuse(
            "invalid",
            `report_id '${input.reportId}' is not the report you were sent (${run.report_id}). No verdict was taken: call again with that id`,
          );
        if (run.verdict !== null)
          return {
            verdict: run.verdict,
            reason: run.reason ?? "",
            cause: run.cause,
            replayed: true,
          };
        if (run.ended_at !== null)
          return yield* refuse(
            "run_closed",
            "this check has ended, so the verdict was not taken",
          );
        if (!stageVerdicts(run.stage).includes(input.verdict))
          return yield* refuse(
            "invalid",
            `'${input.verdict}' is not a verdict of this check: give ${stageVerdicts(
              run.stage,
            )
              .map((each) => `'${each}'`)
              .join(" or ")}. No verdict was taken`,
          );
        const reason = clipped(
          input.reason,
          run.stage === "review"
            ? REVIEW_NOTES_MAX_CHARS
            : MAX_TRIAGE_REASON_CHARS,
        );
        if (reason === null && input.verdict !== "accepted")
          return yield* refuse(
            "invalid",
            input.verdict === "returned"
              ? "notes is empty. No verdict was taken: say, one line per claim, what is missing a proof or not supported and what would support it"
              : "reason is empty. No verdict was taken: say in one or two sentences what the cited requests show",
          );
        yield* sql`UPDATE report_runs
            SET verdict = ${input.verdict}, reason = ${reason},
                cause = ${input.verdict === "couldnt_check" ? input.cause : null}
            WHERE id = ${input.runId} AND verdict IS NULL`;
        return {
          verdict: input.verdict,
          reason: reason ?? "",
          cause: input.verdict === "couldnt_check" ? input.cause : null,
          replayed: false,
        };
      }),
    );
  });

  /**
   * Closes a run: when it ended and, for one that gave no verdict, why. A run already
   * closed is left as it is.
   */
  const finishReportRun = Effect.fn("ObservationStore.finishReportRun")(
    function* (
      runId: string,
      ended?: { readonly cause: string; readonly reason: string | null },
    ) {
      const at = yield* Clock.currentTimeMillis;
      yield* query(
        sql`UPDATE report_runs
            SET ended_at = ${at},
                cause = CASE WHEN verdict IS NULL THEN ${ended?.cause ?? null}
                             ELSE cause END,
                reason = CASE WHEN verdict IS NULL
                              THEN ${clipped(ended?.reason, MAX_TRIAGE_REASON_CHARS)}
                              ELSE reason END
            WHERE id = ${runId} AND ended_at IS NULL`,
      );
    },
  );

  /**
   * The runs a stopped server left open, closed as stopped, for a restart. They are not
   * counted as failures of their stage: the server, not the check, stopped them. Answers
   * the reports they were on.
   */
  const closeOpenReportRuns = Effect.fn("ObservationStore.closeOpenReportRuns")(
    function* (targetId: string) {
      const at = yield* Clock.currentTimeMillis;
      const closed = yield* query(
        sql<{ report_id: string }>`UPDATE report_runs
            SET ended_at = ${at}, cause = COALESCE(cause, 'server_stopped'),
                reason = COALESCE(reason, ${REPORT_RUN_STOPPED_BY_SERVER})
            WHERE target_id = ${targetId} AND ended_at IS NULL
            RETURNING report_id`,
      );
      return [...new Set(closed.map((row) => row.report_id))];
    },
  );

  /* ── Acceptance ────────────────────────────────────────────────────────── */

  /**
   * Accepts a report **in the caller's transaction**: revision 1 of a finding from the
   * report, the report's own row in `reports`, the finding's proofs folder (not copied yet),
   * and the submission `accepted`, with their events. Idempotent: a report that already
   * made a finding answers that finding.
   *
   * - claim, impact and limitations: the report's;
   * - observation ids: the counted positives of the worker's session, in their order, but
   *   none bit gave up checking (round yolo1);
   * - evidence ids: the report's cited requests;
   * - `source_settled_at`: the acceptance's time, one later per conflict, so an intent
   *   confirmed twice in one millisecond still keeps its once-per-settling rule.
   */
  const acceptInTx = Effect.fnUntraced(function* (
    row: ReportRow,
    how: {
      readonly decidedBy: ReportDecider;
      readonly notes: string | null;
      readonly needsOperator: boolean;
      readonly at: number;
      readonly proofsFolderOf: (findingId: string) => string;
    },
  ) {
    const existing = yield* sql<{ id: string }>`SELECT id FROM findings
        WHERE source_report_id = ${row.id}`;
    if (existing[0] !== undefined) return existing[0].id;
    const chain = yield* deps.sessionAttempts(row.attempt_id);
    const positives = yield* sql<{
      id: string;
    }>`SELECT id FROM counted_observations
        WHERE attempt_id IN ${sql.in(chain)} AND outcome = 'positive'
          AND NOT ${sql.literal(UNCHECKED_OBSERVATION_SQL("counted_observations.id"))}
        ORDER BY sequence`;
    const observationIds = distinct(positives.map((each) => each.id));
    const evidenceIds = decodeList(row.cited_requests);
    let findingId: string | undefined;
    let settledAt = how.at;
    for (let tries = 0; findingId === undefined && tries < 16; tries += 1) {
      const next = yield* sql<{
        next: number;
      }>`SELECT COALESCE(MAX(number), 0) + 1 AS next FROM findings`;
      const number = Number(next[0]?.next ?? 1);
      const id = `F-${String(number)}`;
      const inserted = yield* sql<{ id: string }>`INSERT INTO findings (
          id, number, target_id, source_goal_id, source_intent_id, source_attempt_id,
          source_settled_at, revision, created_at, source_report_id, proofs_folder
        ) VALUES (
          ${id}, ${number}, ${row.target_id}, ${row.goal_id}, ${row.intent_id},
          ${row.attempt_id}, ${settledAt}, 1, ${how.at}, ${row.id},
          ${how.proofsFolderOf(id)}
        )
        ON CONFLICT (source_intent_id, source_settled_at) DO NOTHING
        RETURNING id`;
      if (inserted[0] !== undefined) findingId = inserted[0].id;
      else settledAt += 1;
    }
    if (findingId === undefined)
      return yield* refuse(
        "busy",
        `report ${row.id} could not be given a finding: retry`,
      );
    const whatChanged =
      how.decidedBy === "operator"
        ? `Confirmed: the operator accepted report ${row.id}.`
        : how.needsOperator
          ? `Confirmed: report ${row.id}, returned ${String(MAX_REPORT_RETURNS)} times, stored for the operator to check.`
          : `Confirmed: bit's reviewer accepted report ${row.id}.`;
    yield* sql`INSERT INTO finding_revisions (
        finding_id, revision, claim, impact, limitations, observation_ids, evidence_ids,
        author, what_changed, created_at
      ) VALUES (
        ${findingId}, 1, ${row.claim}, ${row.impact}, ${row.limitations},
        ${JSON.stringify(observationIds)}, ${JSON.stringify(evidenceIds)}, 'bit',
        ${whatChanged}, ${how.at}
      )`;
    yield* sql`INSERT INTO reports (
        id, finding_id, source_revision, content, review_notes, needs_operator, created_at
      ) VALUES (
        ${row.id}, ${findingId}, 1, ${row.body}, ${how.notes},
        ${how.needsOperator ? 1 : 0}, ${how.at}
      )`;
    yield* sql`UPDATE report_submissions
        SET state = 'accepted', finding_id = ${findingId},
            verdict_reason = ${how.notes}, decided_by = ${how.decidedBy},
            needs_operator = ${how.needsOperator ? 1 : 0}, failure = NULL,
            settled_at = ${how.at}, updated_at = ${how.at}
        WHERE id = ${row.id}`;
    yield* deps.appendEvent({
      kind: "finding.stored",
      targetId: row.target_id,
      callerScope: null,
      intentId: row.intent_id,
      attemptId: null,
      operation: "store_finding",
      operationId: null,
      subjectId: findingId,
      payload: {
        findingId,
        goalId: row.goal_id,
        intentId: row.intent_id,
        attemptId: row.attempt_id,
        reportId: row.id,
        claim: row.claim,
        observationIds,
      },
      recordedAt: how.at,
    });
    yield* moveEvent(
      row,
      "report.accepted",
      {
        findingId,
        decidedBy: how.decidedBy,
        needsOperator: how.needsOperator,
      },
      how.at,
    );
    yield* oweWake(row, "accepted", how.at);
    return findingId;
  });

  /**
   * Records the verdict bit now owes a worker (findings loop F6c, `report_wakes`), **in the
   * transaction that settles the report** — so a server that stops between the verdict and
   * its delivery finds the debt at its next start. The attempt owed it is the one parked on
   * the intent when the verdict lands, else the one that submitted the report.
   */
  const oweWake = (
    row: ReportRow,
    verdict: "accepted" | "returned" | "dismissed",
    at: number,
  ) =>
    sql`INSERT OR IGNORE INTO report_wakes (
        report_id, target_id, intent_id, attempt_id, verdict, created_at
      ) VALUES (
        ${row.id}, ${row.target_id}, ${row.intent_id},
        COALESCE(
          (SELECT intents.claimed_by_attempt_id FROM intents
            WHERE intents.id = ${row.intent_id} AND ${PARKED}),
          ${row.attempt_id}),
        ${verdict}, ${at}
      )`;

  /** Settles a report on a verdict that is not acceptance: dismissed or returned. */
  const settleInTx = Effect.fnUntraced(function* (
    row: ReportRow,
    how: {
      readonly state: "dismissed" | "returned";
      readonly reason: string;
      readonly decidedBy: ReportDecider;
      readonly at: number;
    },
  ) {
    yield* sql`UPDATE report_submissions
        SET state = ${how.state}, verdict_reason = ${how.reason},
            decided_by = ${how.decidedBy}, failure = NULL, settled_at = ${how.at},
            updated_at = ${how.at}
        WHERE id = ${row.id}`;
    yield* moveEvent(
      row,
      `report.${how.state}`,
      { decidedBy: how.decidedBy, reason: how.reason },
      how.at,
    );
    yield* oweWake(row, how.state, how.at);
  });

  /** Fails a report's review: it waits for the operator. */
  const failInTx = Effect.fnUntraced(function* (
    row: ReportRow,
    stage: ReportStage,
    failure: string,
    at: number,
  ) {
    yield* sql`UPDATE report_submissions
        SET state = 'review_failed', stage = ${stage}, failure = ${failure},
            updated_at = ${at}
        WHERE id = ${row.id}`;
    yield* moveEvent(row, "report.review_failed", { stage, failure }, at);
  });

  /**
   * How many returns the reviewer has made of the session's other reports: what decides
   * whether this one is the last ({@link isReviewerReturn}, the count's own rule).
   */
  const returnsBefore = (row: ReportRow) =>
    Effect.map(
      sql<ReportRow>`SELECT * FROM report_submissions
          WHERE session_attempt_id = ${row.session_attempt_id} AND id <> ${row.id}`,
      (others) => others.map(reportOf).filter(isReviewerReturn).length,
    );

  /**
   * Moves a report by a closed run: the run's verdict, or its lack of one.
   *
   * - triage `valid` → `reviewing`; `dismissed` → `dismissed`; `couldnt_check` → review
   *   failed (the triager could not reach what the report rests on: the operator's);
   * - review `accepted` → accepted, with its finding; `returned` → `returned`, but the
   *   {@link MAX_REPORT_RETURNS}th return of the session is accepted and flagged *needs
   *   your attention* with the notes;
   * - no verdict → one more failure of the stage; the {@link MAX_REPORT_STAGE_FAILURES}th
   *   fails the review.
   *
   * A run of a stage the report has left (an operator's decision came meanwhile) moves
   * nothing.
   */
  const settleReportRun = Effect.fn("ObservationStore.settleReportRun")(
    function* (runId: string, proofsFolderOf: (findingId: string) => string) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const run = (yield* sql<RunRow>`SELECT * FROM report_runs
              WHERE id = ${runId}`)[0];
          if (run === undefined)
            return yield* refuse("not_found", `no report run ${runId}`);
          const row = (yield* rowOf(run.report_id))[0];
          if (row === undefined)
            return yield* refuse(
              "not_found",
              `no report ${run.report_id} is recorded`,
            );
          const live =
            run.stage === "triage"
              ? row.state === "triaging" || row.state === "received"
              : row.state === "reviewing";
          const stay = (moved: boolean): ReportMove => ({
            reportId: row.id,
            state: row.state,
            stage: row.stage,
            findingId: row.finding_id,
            runAgain: false,
            moved,
          });
          if (!live || run.ended_at === null) return stay(false);
          const move = (
            state: ReportState,
            stage: ReportStage,
            findingId: string | null = null,
          ): ReportMove => ({
            reportId: row.id,
            state,
            stage,
            findingId,
            runAgain: state === "triaging" || state === "reviewing",
            moved: true,
          });
          const reason = run.reason ?? "";
          switch (run.verdict) {
            case "valid":
              yield* sql`UPDATE report_submissions
                  SET state = 'reviewing', stage = 'review', stage_failures = 0,
                      updated_at = ${at}
                  WHERE id = ${row.id}`;
              yield* moveEvent(row, "report.reviewing", { reason }, at);
              return move("reviewing", "review");
            case "dismissed":
              yield* settleInTx(row, {
                state: "dismissed",
                reason,
                decidedBy: "triager",
                at,
              });
              return move("dismissed", "triage");
            case "couldnt_check": {
              const failure = `The triager could not check the cited requests${run.cause === null ? "" : ` (${run.cause})`}: ${reason}`;
              yield* failInTx(row, "triage", failure, at);
              return move("review_failed", "triage");
            }
            case "accepted": {
              const findingId = yield* acceptInTx(row, {
                decidedBy: "reviewer",
                notes: run.reason,
                needsOperator: false,
                at,
                proofsFolderOf,
              });
              return move("accepted", "review", findingId);
            }
            case "returned": {
              const before = yield* returnsBefore(row);
              if (before + 1 >= MAX_REPORT_RETURNS) {
                const findingId = yield* acceptInTx(row, {
                  decidedBy: "reviewer",
                  notes: reason,
                  needsOperator: true,
                  at,
                  proofsFolderOf,
                });
                return move("accepted", "review", findingId);
              }
              yield* settleInTx(row, {
                state: "returned",
                reason,
                decidedBy: "reviewer",
                at,
              });
              return move("returned", "review");
            }
            case null: {
              const failures = Number(row.stage_failures) + 1;
              if (failures >= MAX_REPORT_STAGE_FAILURES) {
                yield* sql`UPDATE report_submissions SET stage_failures = ${failures}
                    WHERE id = ${row.id}`;
                const failure = `${String(failures)} ${run.stage === "triage" ? "triage" : "review"} runs ended without a verdict; the last: ${reason === "" ? "it gave none" : reason}`;
                yield* failInTx(row, run.stage, failure, at);
                return move("review_failed", run.stage);
              }
              yield* sql`UPDATE report_submissions
                  SET stage_failures = ${failures}, updated_at = ${at}
                  WHERE id = ${row.id}`;
              return move(
                row.state === "received" ? "triaging" : row.state,
                row.stage,
              );
            }
          }
        }),
      );
    },
  );

  /**
   * Fails a report's review without a run's verdict: its stage could not be run at all —
   * no proxy tool for the triager to read the requests with, no reviewer to run. Only a
   * report a stage runs on.
   */
  const failReportStage = Effect.fn("ObservationStore.failReportStage")(
    function* (reportId: string, stage: ReportStage, failure: string) {
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const row = (yield* rowOf(reportId))[0];
          if (row === undefined || !RUNNING.includes(row.state)) return false;
          yield* failInTx(row, stage, failure, at);
          return true;
        }),
      );
    },
  );

  /**
   * The operator's decision on a report whose review failed (A9b):
   *
   * - `rerun` — the failed stage again, its failures cleared: `triaging` or `reviewing`;
   * - `accept` — accepted as it is, with its finding; the notes, if any, kept as its
   *   review notes;
   * - `return` — returned to the worker with the operator's notes, which are required.
   *
   * Refused when the report is not waiting for the operator.
   */
  const decideReport = Effect.fn("ObservationStore.decideReport")(function* (
    targetId: string,
    reportId: string,
    decision: ReportOperatorDecision,
    proofsFolderOf: (findingId: string) => string,
    /** bit's one more run in YOLO mode (round yolo1): it fails again at its first failure. */
    onceMore = false,
  ) {
    const at = yield* Clock.currentTimeMillis;
    return yield* transaction(
      Effect.gen(function* () {
        const row = (yield* rowOf(reportId))[0];
        if (row === undefined || row.target_id !== targetId)
          return yield* refuse(
            "not_found",
            `no report ${reportId} on this target`,
          );
        if (row.state !== "review_failed")
          return yield* refuse(
            "not_waiting",
            `report ${reportId} is ${row.state}, not waiting for you`,
          );
        const notes = clipped(decision.notes, REVIEW_NOTES_MAX_CHARS);
        switch (decision.action) {
          case "rerun": {
            const state = row.stage === "triage" ? "triaging" : "reviewing";
            yield* sql`UPDATE report_submissions
                SET state = ${state}, failure = NULL,
                    stage_failures = ${onceMore ? MAX_REPORT_STAGE_FAILURES - 1 : 0},
                    updated_at = ${at}
                WHERE id = ${reportId}`;
            yield* moveEvent(
              row,
              "report.rerun",
              { stage: row.stage, ...(onceMore ? { by: "yolo" } : {}) },
              at,
            );
            const moved: ReportMove = {
              reportId,
              state,
              stage: row.stage,
              findingId: null,
              runAgain: true,
              moved: true,
            };
            return moved;
          }
          case "accept": {
            const findingId = yield* acceptInTx(row, {
              decidedBy: "operator",
              notes,
              needsOperator: false,
              at,
              proofsFolderOf,
            });
            const moved: ReportMove = {
              reportId,
              state: "accepted",
              stage: row.stage,
              findingId,
              runAgain: false,
              moved: true,
            };
            return moved;
          }
          case "return": {
            if (notes === null)
              return yield* refuse(
                "invalid",
                "Return needs notes: what the worker should fix or prove. Nothing was changed",
              );
            yield* settleInTx(row, {
              state: "returned",
              reason: notes,
              decidedBy: "operator",
              at,
            });
            const moved: ReportMove = {
              reportId,
              state: "returned",
              stage: row.stage,
              findingId: null,
              runAgain: false,
              moved: true,
            };
            return moved;
          }
        }
      }),
    );
  });

  /* ── Telling the worker ────────────────────────────────────────────────── */

  /**
   * Which rows of `report_wakes` are still owed, as SQL over the alias `wakes`: undelivered
   * — and, for an acceptance, not older than the intent's last completion. An accepted
   * report that completed its intent is finished business: nobody is woken for it, and a
   * Reopen starts the intent over without it (as {@link acceptedReportOfIntent} reads it).
   * A return or a dismissal stays owed until a worker of the intent has it.
   */
  const OWED = sql.literal(`wakes.delivered_at IS NULL
    AND (wakes.verdict <> 'accepted' OR wakes.created_at > COALESCE(
      (SELECT MAX(events.recorded_at) FROM events
        WHERE events.subject_id = wakes.intent_id
          AND events.kind = 'intent.completed'), 0))`);

  const owedWakeOf = (row: {
    report_id: string;
    target_id: string;
    intent_id: string;
    goal_id: string;
    attempt_id: string;
    verdict: string;
    created_at: number;
  }): OwedWake => ({
    reportId: row.report_id,
    targetId: row.target_id,
    intentId: row.intent_id,
    goalId: row.goal_id,
    attemptId: row.attempt_id,
    verdict: row.verdict as OwedWake["verdict"],
    createdAt: Number(row.created_at),
  });

  /**
   * The verdicts an intent's next worker is owed, oldest first (F6c): what the first
   * message of a woken session, or of a fresh worker on the intent, carries.
   */
  const owedWakesOfIntent = Effect.fn("ObservationStore.owedWakesOfIntent")(
    function* (intentId: string) {
      const rows = yield* query(
        sql<
          Parameters<typeof owedWakeOf>[0]
        >`SELECT wakes.report_id, wakes.target_id,
            wakes.intent_id, intents.goal_id, wakes.attempt_id, wakes.verdict,
            wakes.created_at
          FROM report_wakes AS wakes
          JOIN intents ON intents.id = wakes.intent_id
          WHERE wakes.intent_id = ${intentId} AND ${OWED}
          ORDER BY wakes.created_at, wakes.report_id`,
      );
      return rows.map(owedWakeOf);
    },
  );

  /**
   * The verdict an intent's next worker has to know of whatever bit delivered before
   * (F6c fix 1, L1), or `undefined`: the intent's **newest** report, when it was returned
   * or dismissed and the intent has not completed since. A verdict counts as delivered
   * once a harness took the message, and the worker that took it may have died before it
   * acted — so every worker's opening on the intent names this report again, delivered or
   * not.
   *
   * - Nothing newer was submitted: a later report means some worker already acted on it.
   * - Not an acceptance: its intent completes on it, with or without a worker.
   * - Not one from before the intent's last completion: a Reopen starts over.
   */
  const standingVerdictOfIntent = Effect.fn(
    "ObservationStore.standingVerdictOfIntent",
  )(function* (intentId: string) {
    const rows = yield* query(
      sql<{
        id: string;
        state: "returned" | "dismissed";
      }>`SELECT reports.id, reports.state FROM report_submissions AS reports
          WHERE reports.intent_id = ${intentId}
            AND reports.state IN ('returned', 'dismissed')
            AND reports.settled_at > COALESCE(
              (SELECT MAX(recorded_at) FROM events
                WHERE subject_id = ${intentId} AND kind = 'intent.completed'), 0)
            AND NOT EXISTS (SELECT 1 FROM report_submissions AS newer
              WHERE newer.intent_id = reports.intent_id
                AND (newer.created_at > reports.created_at
                  OR (newer.created_at = reports.created_at
                    AND newer.id > reports.id)))
          LIMIT 1`,
    );
    return rows[0] === undefined
      ? undefined
      : { reportId: rows[0].id, verdict: rows[0].state };
  });

  /**
   * Every wake of the target that is due (F6c): a verdict still owed whose intent is held
   * by a **parked** attempt — `parkedAttemptId` — oldest first. What the goal loop
   * delivers ahead of fresh starts, and what a restart finds.
   */
  const wakesDue = Effect.fn("ObservationStore.wakesDue")(function* () {
    const rows = yield* query(
      sql<
        Parameters<typeof owedWakeOf>[0] & { parked_attempt_id: string }
      >`SELECT wakes.report_id, wakes.target_id, wakes.intent_id, intents.goal_id,
          wakes.attempt_id, wakes.verdict, wakes.created_at,
          intents.claimed_by_attempt_id AS parked_attempt_id
        FROM report_wakes AS wakes
        JOIN intents ON intents.id = wakes.intent_id
        WHERE ${PARKED} AND ${OWED}
        ORDER BY wakes.created_at, wakes.report_id`,
    );
    return rows.map((row) => ({
      ...owedWakeOf(row),
      parkedAttemptId: row.parked_attempt_id,
    }));
  });

  /**
   * Every verdict bit owed or owes on a goal's reports (F6c), by report: whether it was
   * delivered, to which attempt and how. What the goal page says of who was told.
   */
  const reportWakesOfGoal = Effect.fn("ObservationStore.reportWakesOfGoal")(
    function* (goalId: string) {
      const rows = yield* query(
        sql<{
          report_id: string;
          verdict: OwedWake["verdict"];
          delivered_to_attempt_id: string | null;
          delivered_by: "await" | "wake" | "fresh" | null;
        }>`SELECT wakes.report_id, wakes.verdict, wakes.delivered_to_attempt_id,
            wakes.delivered_by
          FROM report_wakes AS wakes
          JOIN intents ON intents.id = wakes.intent_id
          WHERE intents.goal_id = ${goalId}
          ORDER BY wakes.created_at, wakes.report_id`,
      );
      return rows.map((row): ReportWake => ({
        reportId: row.report_id,
        verdict: row.verdict,
        deliveredTo: row.delivered_to_attempt_id,
        deliveredBy: row.delivered_by,
      }));
    },
  );

  /**
   * The verdicts reached a worker (F6c): as the answer to its `await_report_verdict`
   * (`await`), as the first message of the session bit reopened for it (`wake`), or as the
   * first message of a fresh worker (`fresh`). First time only; the report's own `told_at`
   * is set with it. Answers how many it marked.
   */
  const markWakesDelivered = Effect.fn("ObservationStore.markWakesDelivered")(
    function* (
      reportIds: readonly string[],
      to: {
        readonly attemptId: string;
        readonly by: "await" | "wake" | "fresh";
      },
    ) {
      if (reportIds.length === 0) return 0;
      const at = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const marked = yield* sql<{ report_id: string }>`UPDATE report_wakes
              SET delivered_at = ${at}, delivered_to_attempt_id = ${to.attemptId},
                  delivered_by = ${to.by}
              WHERE report_id IN ${sql.in(reportIds)} AND delivered_at IS NULL
              RETURNING report_id`;
          yield* sql`UPDATE report_submissions SET told_at = ${at}
              WHERE id IN ${sql.in(reportIds)} AND told_at IS NULL
                AND state IN ('accepted', 'returned', 'dismissed')`;
          return marked.length;
        }),
      );
    },
  );

  /**
   * The report that holds an intent's worker (F6c), or `undefined`: its newest report still
   * in flight — with the triager, the reviewer, or the operator after a failed review — or
   * settled with its verdict still owed. While there is one, the worker whose turn ends is
   * parked rather than moved on, and `end_attempt` is refused to the session that
   * submitted it.
   */
  const reportHoldingIntent = Effect.fn("ObservationStore.reportHoldingIntent")(
    function* (intentId: string) {
      const rows = yield* query(
        sql<{
          id: string;
          state: ReportState;
        }>`SELECT reports.id, reports.state FROM report_submissions AS reports
            LEFT JOIN report_wakes AS wakes ON wakes.report_id = reports.id
            WHERE reports.intent_id = ${intentId}
              AND (reports.state IN ('received', 'triaging', 'reviewing')
                   OR (reports.state = 'review_failed' AND reports.unchecked_at IS NULL)
                   OR (wakes.report_id IS NOT NULL AND ${OWED}))
            ORDER BY reports.created_at DESC, reports.id DESC LIMIT 1`,
      );
      const row = rows[0];
      return row === undefined
        ? undefined
        : {
            reportId: row.id,
            state: row.state,
            /** Whether a verdict is in and only its delivery is owed. */
            decided: !IN_FLIGHT.includes(row.state),
            /** Its review failed: the operator decides it. */
            withOperator: row.state === "review_failed",
          };
    },
  );

  /** The finding's proofs are in its folder. */
  const markProofsCopied = Effect.fn("ObservationStore.markProofsCopied")(
    function* (findingId: string) {
      const at = yield* Clock.currentTimeMillis;
      yield* query(
        sql`UPDATE findings SET proofs_copied_at = ${at}
            WHERE id = ${findingId} AND proofs_copied_at IS NULL`,
      );
    },
  );

  /**
   * The reports of a goal whose review failed and that hold their intent still, with whether
   * bit's one more try in YOLO mode was made (round yolo1).
   */
  const failedReportsOfGoal = Effect.fn("ObservationStore.failedReportsOfGoal")(
    function* (goalId: string) {
      const rows = yield* query(
        sql<{
          id: string;
          stage: ReportStage;
          tried: number;
          failure: string | null;
        }>`
          SELECT id, stage, failure,
              EXISTS (SELECT 1 FROM report_runs
                WHERE report_runs.report_id = report_submissions.id
                  AND report_runs.stage = report_submissions.stage
                  AND report_runs.trigger = 'yolo') AS tried
            FROM report_submissions
            WHERE goal_id = ${goalId} AND state = 'review_failed'
              AND unchecked_at IS NULL
            ORDER BY updated_at, id`,
      );
      return rows.map((row) => ({
        reportId: row.id,
        stage: row.stage,
        tried: Number(row.tried) === 1,
        reason: row.failure,
      }));
    },
  );

  return {
    failedReportsOfGoal,
    report,
    reportRuns,
    reportRunsOfTarget,
    reportRun,
    reportReceipt,
    reportsInFlight,
    unsettledReportsOfIntent,
    reportsOfIntent,
    reviewFailedReports,
    reportsOfGoal,
    pendingReportOf,
    acceptedReportOfIntent,
    reportReviewContext,
    findingsMissingProofs,
    beginReport,
    startReportRun,
    bindReportRunSession,
    recordReportRunVerdict,
    finishReportRun,
    closeOpenReportRuns,
    settleReportRun,
    failReportStage,
    decideReport,
    owedWakesOfIntent,
    standingVerdictOfIntent,
    reportWakesOfGoal,
    wakesDue,
    markWakesDelivered,
    reportHoldingIntent,
    markProofsCopied,
  };
});

/**
 * The problem of a report's marker results against the intent's declared markers and its
 * cited requests, or `undefined`:
 *
 * - each names a declared marker, once, and every declared marker has one;
 * - at least one present marker is `observed` — that is what a finding confirms — when
 *   the intent declares one;
 * - an `observed` or `not_observed` result names the requests that show it, and every
 *   request it names is among `cited_requests`.
 */
export const reportMarkerProblem = (
  results: readonly ReportMarkerResult[],
  declared: readonly {
    readonly id: string;
    readonly kind: string;
    readonly text: string;
  }[],
  cited: readonly string[],
): string | undefined => {
  const list = declared
    .map((marker) => `${marker.id} (${marker.text})`)
    .join("; ");
  const seen = new Set<string>();
  for (const each of results) {
    if (!declared.some((marker) => marker.id === each.marker))
      return `marker_results names '${each.marker}', which is not a marker of your intent. Its markers: ${list}. ${NOT_RECORDED}`;
    if (seen.has(each.marker))
      return `marker_results lists ${each.marker} twice: one entry per marker. ${NOT_RECORDED}`;
    seen.add(each.marker);
  }
  const missing = declared.filter((marker) => !seen.has(marker.id));
  if (missing.length > 0)
    return `marker_results has no entry for ${missing.map((marker) => marker.id).join(", ")}: one entry per marker your task declares — ${list}. ${NOT_RECORDED}`;
  const presentSeen = results.some(
    (each) =>
      each.result === "observed" &&
      declared.some(
        (marker) => marker.id === each.marker && marker.kind === "present",
      ),
  );
  // An intent that declares no present marker (one made before markers) is not held to it.
  const presentDeclared = declared.some((marker) => marker.kind === "present");
  if (presentDeclared && !presentSeen)
    return `no present marker is 'observed' in marker_results, and a report confirms a claim by one. If you saw none, the claim is not confirmed: end your attempt as your task says. ${NOT_RECORDED}`;
  const citedIds = new Set(cited);
  for (const each of results) {
    if (each.result !== "not_checked" && each.requestIds.length === 0)
      return `${each.marker} is '${each.result}' and names no request_ids: give the Caido ids of the requests that show it. ${NOT_RECORDED}`;
    const uncited = each.requestIds.filter((id) => !citedIds.has(id.trim()));
    if (uncited.length > 0)
      return `${each.marker} names request ${uncited.join(", ")}, which cited_requests does not list: every request a marker rests on is cited. ${NOT_RECORDED}`;
  }
  return undefined;
};

export type ReportOperations = Effect.Success<
  ReturnType<typeof makeReportOperations>
>;
