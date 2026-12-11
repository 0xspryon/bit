/**
 * A worker's report on a finding intent (findings loop F6b-1): `submit_report` and
 * `await_report_verdict`, on the worker's endpoint.
 *
 * `submit_report` answers at once with a receipt — the review runs in the review service,
 * not in the call — and `await_report_verdict` holds until a verdict is in or the hold runs
 * out (`ReportReview`). Both refuse any credential but a worker attempt's.
 */
import {
  AWAIT_REPORT_VERDICT_DESCRIPTION,
  SUBMIT_REPORT_DESCRIPTION,
} from "@bit/prompts";
import {
  MarkerResultValue,
  ReportAwaitAnswer,
  ReportState,
  optionalNone,
} from "@bit/contracts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import type { ReportRefused } from "../persistence/reportStore";
import { ReportReview, type ReportUnavailable } from "../run/reportReviewApi";
import { McpInvocation } from "./invocation";

const MarkerResultArg = Schema.Struct({
  marker: Schema.NonEmptyString.annotate({
    description: "The marker's id from your task: P1, A1, N1…",
  }),
  result: MarkerResultValue,
  request_ids: Schema.Array(Schema.String).annotate({
    description:
      "The Caido ids of the stored requests that show it; empty for not_checked.",
  }),
  note: optionalNone(Schema.String, {
    description: "What was seen, in a line.",
  }),
});

export const SubmitReportArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Yours: the same value answers the same receipt; a new submission takes a new one.",
  }),
  claim: Schema.String,
  impact: Schema.String,
  limitations: Schema.String,
  marker_results: Schema.Array(MarkerResultArg),
  cited_requests: Schema.Array(Schema.String),
  report_body: Schema.String,
  proof_paths: Schema.Array(Schema.String).annotate({
    description: "Proof files, relative to your attempt folder: proofs/<file>.",
  }),
});

export const SubmitReportResult = Schema.Struct({
  report_id: Schema.String,
  state: Schema.Literal("received"),
  replayed: Schema.Boolean,
  next: Schema.String,
});

/** Why a report call was refused: the store's reasons, and the two of the call itself. */
export class ReportToolRefused extends Schema.TaggedError<ReportToolRefused>()(
  "ReportToolRefused",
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
      "stale",
      "unauthorized",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {}

export const SubmitReport = Tool.make("submit_report", {
  description: SUBMIT_REPORT_DESCRIPTION,
  parameters: SubmitReportArgs,
  success: SubmitReportResult,
  failure: ReportToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const AwaitReportVerdictArgs = Schema.Struct({
  report_id: Schema.NonEmptyString.annotate({
    description: "The report_id submit_report answered.",
  }),
});

export const AwaitReportVerdictResult = Schema.Struct({
  report_id: Schema.String,
  verdict: ReportAwaitAnswer,
  state: ReportState,
  /** The reviewer's or operator's notes, or the triager's reason for a dismissal. */
  notes: Schema.NullOr(Schema.String),
  finding_id: Schema.NullOr(Schema.String),
  /** Which return or dismissal of your session this is, 1 to 3; null otherwise. */
  count: Schema.NullOr(Schema.Int),
  next: Schema.String,
});

export const AwaitReportVerdict = Tool.make("await_report_verdict", {
  description: AWAIT_REPORT_VERDICT_DESCRIPTION,
  parameters: AwaitReportVerdictArgs,
  success: AwaitReportVerdictResult,
  failure: ReportToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** What a worker is told after a receipt. */
export const REPORT_RECEIVED_NEXT =
  "A triager checks your marker results, then a reviewer checks the report against its proofs. Call await_report_verdict with this report_id now, once. If it answers still_reviewing, end your turn without calling end_attempt: bit parks your attempt and wakes this same session with the verdict.";

const refusedOf = (
  failure:
    | ReportRefused
    | ReportUnavailable
    | { readonly _tag: "MutationError" | "StoredRowError" | "DatabaseError" },
): ReportToolRefused => {
  switch (failure._tag) {
    case "ReportRefused":
      return new ReportToolRefused({
        reason: failure.reason,
        detail: failure.detail,
      });
    case "ReportUnavailable":
      return new ReportToolRefused({
        reason: "unavailable",
        detail: failure.detail,
      });
    default: {
      const mutation = failure as {
        readonly _tag: string;
        readonly reason?: string;
        readonly message?: string;
      };
      return new ReportToolRefused({
        reason:
          mutation._tag === "MutationError" &&
          (mutation.reason === "stale" || mutation.reason === "unauthorized")
            ? mutation.reason
            : "unavailable",
        detail: `nothing was recorded: ${mutation.message ?? mutation._tag}`,
      });
    }
  }
};

/** The two handlers, against the review service when this process has one. */
export const reportHandlers = Effect.gen(function* () {
  const review = yield* Effect.serviceOption(ReportReview);
  const service = Effect.suspend(() =>
    Option.isSome(review)
      ? Effect.succeed(review.value)
      : Effect.fail(
          new ReportToolRefused({
            reason: "unavailable",
            detail:
              "this server runs no report review, so there is no one to check a report; nothing was recorded",
          }),
        ),
  );
  const workerOnly = Effect.gen(function* () {
    const caller = yield* McpInvocation;
    if (caller._tag !== "attempt")
      return yield* new ReportToolRefused({
        reason: "unauthorized",
        detail:
          "reports are a worker's, and this credential is not a worker attempt's; nothing was recorded",
      });
    return caller;
  });
  return {
    submit_report: Effect.fn("submit_report")(function* (
      input: typeof SubmitReportArgs.Type,
    ) {
      const caller = yield* workerOnly;
      const reviews = yield* service;
      const receipt = yield* reviews
        .submit(caller, {
          operationId: input.operation_id,
          claim: input.claim,
          impact: input.impact,
          limitations: input.limitations,
          markerResults: input.marker_results.map((each) => ({
            marker: each.marker,
            result: each.result,
            requestIds: each.request_ids,
            ...(each.note === undefined ? {} : { note: each.note }),
          })),
          citedRequests: input.cited_requests,
          reportBody: input.report_body,
          proofPaths: input.proof_paths,
        })
        .pipe(Effect.mapError(refusedOf));
      return {
        report_id: receipt.reportId,
        state: "received" as const,
        replayed: receipt.replayed,
        next: REPORT_RECEIVED_NEXT,
      };
    }),
    await_report_verdict: Effect.fn("await_report_verdict")(function* (
      input: typeof AwaitReportVerdictArgs.Type,
    ) {
      const caller = yield* workerOnly;
      const reviews = yield* service;
      const answer = yield* reviews
        .awaitVerdict(caller, input.report_id.trim())
        .pipe(Effect.mapError(refusedOf));
      return {
        report_id: answer.reportId,
        verdict: answer.answer,
        state: answer.state,
        notes: answer.notes,
        finding_id: answer.findingId,
        count: answer.count,
        next: answer.next,
      };
    }),
  };
});
