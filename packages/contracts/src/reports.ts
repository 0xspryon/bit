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
 * `accepted`, `returned`, `dismissed` or `still_reviewing` — the last also while its review
 * has failed and the operator decides it. A worker answered `still_reviewing` ends its turn:
 * its attempt is **parked**, keeping its intent, and bit wakes the same session with the
 * verdict as its first message (findings loop F6c). On acceptance bit stores revision 1 of
 * a finding and its report in one transaction, and only then may the worker end its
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
  // bit could not check it, twice, in YOLO mode: no verdict will come (round yolo1).
  "unchecked",
]);
export type ReportAwaitAnswer = typeof ReportAwaitAnswer.Type;

/** Dismissals of one attempt's reports before the worker is told to end inconclusive. */
export const MAX_REPORT_DISMISSALS = 3;
/** Returns of one attempt's reports; the last is stored accepted, needing the operator. */
export const MAX_REPORT_RETURNS = 3;
/** Runs of one stage that may end without a verdict before the review fails. */
export const MAX_REPORT_STAGE_FAILURES = 3;

/**
 * How long `await_report_verdict` holds before it answers `still_reviewing`: five minutes
 * (findings loop F6c; 120 s before it). A verdict that lands inside the hold is the call's
 * answer; after it the worker ends its turn, its attempt is parked, and bit wakes the same
 * session with the verdict. Claude Code's 300 s no-progress limit is lifted by bit's own
 * per-server `timeout` (a 268 s hold came back intact in F6b-1), and Pi's `node:http`
 * transport imposes none (a 300 s hold is checked live in F6c's report).
 */
export const REPORT_VERDICT_HOLD_MS = 300_000;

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
  /**
   * How it failed (F6b-1 review 1, n2), so the card's head says the right thing:
   * `no_verdict` — its runs ended without a verdict, {@link MAX_REPORT_STAGE_FAILURES} times
   * since it was last sent to the stage;
   * `could_not_run` — the stage could not be started at all (no proxy tool, no checker);
   * `couldnt_check` — the triager ran and could not reach what the report rests on.
   */
  failureKind: Schema.Literals([
    "no_verdict",
    "could_not_run",
    "couldnt_check",
  ]),
  /**
   * The stage's runs that ended without a verdict, oldest first: when, and why. All of
   * them — a Re-run that fails again adds its runs to the earlier ones (F6b-2 review 1,
   * n11), so the page counts what actually failed.
   */
  failedRuns: Schema.Array(
    Schema.Struct({ endedAt: Schema.Finite, reason: Schema.String }),
  ),
  failedAt: Schema.Finite,
  submittedAt: Schema.Finite,
  /** Left unchecked in YOLO mode (round yolo1), since when: it holds nothing back. */
  uncheckedAt: Schema.optionalKey(Schema.Finite),
});
export type ReportReviewFailedView = typeof ReportReviewFailedView.Type;

/**
 * One report of an intent, as the goal page carries it through the pipeline (findings loop
 * F6b-2, A9b K3–K3c): the intent's row says where its newest report stands — received,
 * being triaged, under review, returned (n of 3), accepted → F-n, dismissed (n of 3) — and
 * each attempt lists its own reports under it.
 */
export const IntentReportView = Schema.Struct({
  reportId: Schema.String,
  /** The attempt it was submitted under. */
  attemptId: Schema.String,
  state: ReportState,
  /** The stage it is at, or the one it was settled or failed in. */
  stage: ReportStage,
  /**
   * Which return (or dismissal) of its worker session this was, for a report the reviewer
   * returned or the triager dismissed: "1 of 3". Null otherwise — for a report the
   * operator returned too, which is none of the reviewer's {@link MAX_REPORT_RETURNS}.
   */
  count: Schema.NullOr(Schema.Int),
  /**
   * For a returned or a dismissed report: the attempt whose worker was told its verdict
   * (findings loop F6c), or null — while it is owed to the intent's next worker
   * ({@link verdictOwed}), or when bit holds no record of its delivery because it was sent
   * back before F6c (no `verdictOwed`; Follow-ups L). Absent for any other report.
   */
  toldAttempt: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        attemptId: Schema.String,
        number: Schema.Int,
        chainIndex: Schema.NullOr(Schema.Int),
        /**
         * How the verdict reached that attempt's worker (findings loop F6c): as the answer
         * to its own `await_report_verdict` (`await`), as the first message of the parked
         * session bit reopened (`wake`), or as the first message of a fresh worker
         * (`fresh`).
         */
        by: Schema.Literals(["await", "wake", "fresh"]),
      }),
    ),
  ),
  /**
   * Its verdict is still owed to a worker (findings loop F6c): nobody has been told, and
   * the next worker on the intent — the parked one bit wakes, or the one the operator
   * starts — gets it with its first message. Absent once delivered, and for a report sent
   * back before F6c, which bit never delivers (Follow-ups L, fuk R1-n3).
   */
  verdictOwed: Schema.optionalKey(Schema.Literal(true)),
  /** The reviewer's or the operator's notes, or the triager's reason. */
  notes: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(
    Schema.Literals(["triager", "reviewer", "operator"]),
  ),
  /** Accepted after the third return: the reviewer left it to the operator. */
  needsOperator: Schema.Boolean,
  /** The finding its acceptance stored. */
  findingId: Schema.NullOr(Schema.String),
  /** Since when bit has given up checking it (YOLO mode); absent for any other. */
  uncheckedAt: Schema.optionalKey(Schema.Finite),
  submittedAt: Schema.Finite,
  /** When it left the pipeline, or when it last moved while in it. */
  updatedAt: Schema.Finite,
});
export type IntentReportView = typeof IntentReportView.Type;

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

/**
 * A verdict as bit words it for the worker it is owed to (findings loop F6c): who gave it
 * and which of the session's returns or dismissals it is — "returned by the reviewer ·
 * return 2 of 3", "accepted by the operator · stored as F-6". One wording for the wake
 * message, the goal page and the transcript.
 */
export const reportVerdictWords = (report: {
  readonly verdict: "accepted" | "returned" | "dismissed";
  readonly decidedBy: "triager" | "reviewer" | "operator" | null;
  readonly findingId: string | null;
  /** Which return or dismissal of its worker session it is; null when it has no number. */
  readonly count: number | null;
}): string => {
  const who =
    report.decidedBy === "operator"
      ? "the operator"
      : report.verdict === "dismissed"
        ? "the triager"
        : "the reviewer";
  const numbered =
    report.count === null || report.verdict === "accepted"
      ? ""
      : report.verdict === "returned"
        ? ` · return ${String(report.count)} of ${String(MAX_REPORT_RETURNS)}`
        : ` · dismissal ${String(report.count)} of ${String(MAX_REPORT_DISMISSALS)}`;
  const stored =
    report.verdict === "accepted" && report.findingId !== null
      ? ` · stored as ${report.findingId}`
      : "";
  return `${report.verdict} by ${who}${numbered}${stored}`;
};

/** One run of the triager or the reviewer on a report, as its read-only page shows it. */
export const ReportRunView = Schema.Struct({
  runId: Schema.String,
  stage: ReportStage,
  /** Which run of its stage this is, from 1. */
  number: Schema.Int,
  sessionId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  /** The driver of the harness it ran on, as recorded when it started. */
  driver: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  startedAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  /** What it answered; null while it runs and when it ended without a verdict. */
  verdict: Schema.NullOr(
    Schema.Literals([
      "valid",
      "dismissed",
      "couldnt_check",
      "accepted",
      "returned",
    ]),
  ),
  /** Why it ended without a verdict, when it did. */
  cause: Schema.NullOr(Schema.String),
  /** Its reason or notes, in its own words: untrusted agent text. */
  reason: Schema.NullOr(Schema.String),
});
export type ReportRunView = typeof ReportRunView.Type;

/**
 * A request a report cites that is an actor's identity request (Follow-ups M): resolved
 * when the report was submitted, from the mark its observation gave the request, with the
 * account that actor acts as in the observation's cases (null when bit cannot tell).
 */
export const CitedIdentity = Schema.Struct({
  caidoId: Schema.String,
  actorId: Schema.String,
  account: Schema.NullOr(Schema.String),
});
export type CitedIdentity = typeof CitedIdentity.Type;

/** A cited identity mark in words, as the report's pages show it: `identifies alice (alice)`. */
export const citedIdentityWords = (mark: CitedIdentity): string =>
  `identifies ${mark.actorId}${mark.account === null ? "" : ` (${mark.account})`}`;

/** What a report check session was given: the report as the worker submitted it. */
export const ReportCheckedView = Schema.Struct({
  reportId: Schema.String,
  goalId: Schema.String,
  intentId: Schema.String,
  attemptId: Schema.String,
  state: ReportState,
  claim: Schema.String,
  impact: Schema.String,
  limitations: Schema.String,
  markerResults: Schema.Array(ReportMarkerResult),
  citedRequests: Schema.Array(Schema.String),
  /** Which cited requests are identity requests, and for whom; empty before Follow-ups M. */
  identities: Schema.Array(CitedIdentity),
  proofFiles: Schema.Array(Schema.String),
  /** The finding its acceptance stored, for an accepted report. */
  findingId: Schema.NullOr(Schema.String),
  /**
   * Which return or dismissal of its worker session it was: "1 of 3". The last return,
   * stored accepted, keeps its number. Null for a report that was neither.
   */
  count: Schema.NullOr(Schema.Int),
});
export type ReportCheckedView = typeof ReportCheckedView.Type;

/** No run of this id on this target's reports. */
export class ReportRunNotFound extends Schema.TaggedError<ReportRunNotFound>()(
  "ReportRunNotFound",
  { runId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}
