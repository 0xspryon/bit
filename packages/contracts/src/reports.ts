/**
 * A worker's report on a finding intent, and its asynchronous review (findings loop F6b;
 * DECISIONS §16; plan F6b).
 *
 * ## The flow
 *
 * A worker on a finding intent records its observations, exports proofs into its attempt
 * folder's `proofs/`, and **submits a report** (`submit_report`): its claim, impact and
 * limitations as short fields of their own, what it saw of each declared marker with the
 * request ids that show it, the requests it cites, the report's body and the proof files.
 * bit answers at once with a receipt — `{ report_id, state: "received" }` — and drives the
 * report through a stored pipeline:
 *
 *     received → triaging → reviewing → accepted | returned | dismissed
 *
 * 1. **Triage** (the F4/F5 triager, same session kind, budget and `submit_verdict`): do the
 *    cited requests show the marker results the report claims? Dismissed ends the report.
 * 2. **Review** (the `report_reviewer` role, read-only): is every claim of the report
 *    supported by its proofs? Accepted, or returned with what is missing.
 *
 * The worker waits for the verdict with `await_report_verdict`, a held call that answers
 * `accepted`, `returned`, `dismissed` or `still_reviewing`. On acceptance bit stores revision
 * 1 of a finding and its report in one transaction, and only then may the worker end its
 * attempt Positive.
 *
 * ## Counts
 *
 * - {@link MAX_REPORT_DISMISSALS} dismissals on one attempt → the worker is told to end
 *   inconclusive with `triage_dismissed`.
 * - {@link MAX_REPORT_RETURNS} returns of one attempt's reports: the third return is not
 *   sent back — the report is stored **accepted, flagged needs your attention**, with the
 *   reviewer's last notes.
 * - {@link MAX_REPORT_STAGE_FAILURES} runs of one stage that gave no verdict → *review
 *   failed*, waiting for the operator's Re-run, Accept or Return.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { MarkerResultValue } from "./intentKind";

/** Where a report stands. `review_failed` waits for the operator. */
export const ReportState = Schema.Literals([
  "received",
  "triaging",
  "reviewing",
  "accepted",
  "returned",
  "dismissed",
  "review_failed",
]);
export type ReportState = typeof ReportState.Type;

/** The states a report has left the pipeline in: nothing moves it again. */
export const REPORT_SETTLED_STATES: readonly ReportState[] = [
  "accepted",
  "returned",
  "dismissed",
];

/** Whether a report is still with bit or the operator: not accepted, returned or dismissed. */
export const reportInFlight = (state: ReportState): boolean =>
  !REPORT_SETTLED_STATES.includes(state);

/** The two checks a report goes through, in order. */
export const ReportStage = Schema.Literals(["triage", "review"]);
export type ReportStage = typeof ReportStage.Type;

/** What a reviewer answers: the report holds, or it goes back with what is missing. */
export const ReviewVerdict = Schema.Literals(["accepted", "returned"]);
export type ReviewVerdict = typeof ReviewVerdict.Type;

/** What `await_report_verdict` answers. */
export const ReportAwaitAnswer = Schema.Literals([
  "accepted",
  "returned",
  "dismissed",
  "still_reviewing",
]);
export type ReportAwaitAnswer = typeof ReportAwaitAnswer.Type;

/** Dismissals of one attempt's reports before the worker is told to end inconclusive. */
export const MAX_REPORT_DISMISSALS = 3;
/** Returns of one attempt's reports; the last is stored accepted, needing the operator. */
export const MAX_REPORT_RETURNS = 3;
/** Runs of one stage that may end without a verdict before the review fails. */
export const MAX_REPORT_STAGE_FAILURES = 3;

/**
 * How long `await_report_verdict` holds before it answers `still_reviewing` (measured in
 * F6b-1, the report's table): below Claude Code's 300 s no-progress limit, which bit's own
 * per-server `timeout` lifts but which a registration that lost it would hold to, and below
 * anything Pi's `node:http` transport imposes (none measured).
 */
export const REPORT_VERDICT_HOLD_MS = 120_000;

/** The longest a report's short fields (claim, impact, limitations) may be. */
export const REPORT_SHORT_FIELD_MAX_CHARS = 2_000;
/** The longest a report's body may be. */
export const REPORT_BODY_MAX_CHARS = 60_000;
/** The most proof files one report may name. */
export const REPORT_MAX_PROOFS = 50;
/** The longest a reviewer's notes may be. */
export const REVIEW_NOTES_MAX_CHARS = 4_000;

/** One marker's result as a report gives it: with the requests that show it. */
export const ReportMarkerResult = Schema.Struct({
  marker: Schema.String,
  result: MarkerResultValue,
  /** The Caido ids of the stored requests that show it; empty for `not_checked`. */
  requestIds: Schema.Array(Schema.String),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ReportMarkerResult = typeof ReportMarkerResult.Type;

/**
 * A report waiting for the operator because its review failed (A9b; F6b-1's one web item):
 * what the goal page's *Waiting for you* lists, with Re-run, Accept and Return.
 */
export const ReportReviewFailedView = Schema.Struct({
  reportId: Schema.String,
  goalId: Schema.String,
  intentId: Schema.String,
  attemptId: Schema.String,
  claim: Schema.String,
  /** The stage whose runs gave no verdict, or that could not run at all. */
  stage: ReportStage,
  /** Why, in a sentence: the last run's failure. */
  failure: Schema.String,
  failedAt: Schema.Finite,
  submittedAt: Schema.Finite,
});
export type ReportReviewFailedView = typeof ReportReviewFailedView.Type;

/** The operator's decision on a report whose review failed. */
export const ReportOperatorDecision = Schema.Struct({
  action: Schema.Literals(["rerun", "accept", "return"]),
  /** With `return`, required: what the worker should fix. Optional with `accept`. */
  notes: Schema.optionalKey(Schema.String),
});
export type ReportOperatorDecision = typeof ReportOperatorDecision.Type;

/** A decision that cannot be taken: no such report, not waiting, or no notes to return. */
export class ReportDecisionRefused extends Schema.TaggedError<ReportDecisionRefused>()(
  "ReportDecisionRefused",
  {
    reason: Schema.Literals(["not_found", "not_waiting", "invalid", "busy"]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/** Where a report stands once the operator's decision is taken. */
export const ReportDecisionView = Schema.Struct({
  reportId: Schema.String,
  state: ReportState,
  /** The finding an Accept stored; null otherwise. */
  findingId: Schema.NullOr(Schema.String),
});
export type ReportDecisionView = typeof ReportDecisionView.Type;

/** The worker's one-line notice when a verdict lands while it is not waiting. */
export const reportVerdictNotice = (reportId: string): string =>
  `The verdict for report ${reportId} is ready; call await_report_verdict.`;
