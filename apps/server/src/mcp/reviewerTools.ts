/**
 * The report reviewer's tools (findings loop F6b-1): `read_finding` and `submit_verdict`.
 *
 * ## The grant is the tool list
 *
 * Served on its own endpoint (`reviewer/mcp`), whose middleware admits only a `reviewer`
 * credential — one minted per run of the reviewer on one report, revoked when the run ends.
 * The tool list is `@bit/prompts`' `ROLE_TOOLS.report_reviewer`: a finding bit already holds,
 * and the verdict. Everything else it reads — the report and its proofs in its folder, the
 * proxy's stored requests — it reads with the harness's own tools, read-only on Claude Code.
 *
 * The verdict is written onto the run's own row, once, while that run is open
 * (`store.recordReportRunVerdict`); the report is moved by the review service once the run
 * has closed, which is told here that a verdict is in ({@link ReportReview.verdictGiven}).
 * A worker's or a triager's credential is refused `401` here before any tool list is
 * produced: no worker accepts its own report. A verdict from a session that has not read
 * report.md and every cited request is refused once, never twice (Follow-ups M, item 4).
 */
import { REVIEW_NOTES_MAX_CHARS, ReviewVerdict } from "@bit/contracts";
import { REVIEW_VERDICT_DESCRIPTION } from "@bit/prompts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { REPORT_NOT_READ } from "../run/proxyLookup";
import { ReportReview } from "../run/reportReviewApi";
import { ReadFinding, readFindingHandler } from "./findingTools";
import { McpInvocation } from "./invocation";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { VERDICT_TAKEN_NEXT } from "./triagerTools";

export const ReviewVerdictArgs = Schema.Struct({
  report_id: Schema.NonEmptyString.annotate({
    description: "The report's id, from your message.",
  }),
  verdict: ReviewVerdict.annotate({
    description:
      "accepted: every claim is supported by the proofs and cited requests. returned: one is not.",
  }),
  notes: Schema.String.check(
    Schema.isMaxLength(REVIEW_NOTES_MAX_CHARS),
  ).annotate({
    description:
      "With returned, required: one line per unsupported claim and what would support it; the worker is sent them word for word. With accepted, anything the operator should know, or empty.",
  }),
});

export const ReviewVerdictResult = Schema.Struct({
  report_id: Schema.String,
  verdict: ReviewVerdict,
  /** A second call: the first verdict stands and nothing was written again. */
  replayed: Schema.Boolean,
  next: Schema.String,
});

export class ReviewVerdictRefused extends Schema.TaggedError<ReviewVerdictRefused>()(
  "ReviewVerdictRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "invalid",
      "closed",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {}

export const ReviewSubmitVerdict = Tool.make("submit_verdict", {
  description: REVIEW_VERDICT_DESCRIPTION,
  parameters: ReviewVerdictArgs,
  success: ReviewVerdictResult,
  failure: ReviewVerdictRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ReviewerToolkit = roleToolkit("report_reviewer", {
  read_finding: ReadFinding,
  submit_verdict: ReviewSubmitVerdict,
});

export const ReviewerToolkitLayer = ReviewerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    // The review service, when this process runs it: told a verdict is in.
    const review = yield* Effect.serviceOption(ReportReview);
    return ReviewerToolkit.of(
      roleHandlers("report_reviewer", {
        read_finding: readFindingHandler(stores),
        submit_verdict: Effect.fn("submit_verdict")(function* (input) {
          const caller = yield* McpInvocation;
          if (caller._tag !== "reviewer")
            return yield* new ReviewVerdictRefused({
              reason: "unauthorized",
              detail:
                "submit_verdict here is the report reviewer's tool, and this credential is not a reviewer's; no verdict was taken",
            });
          // A verdict from a session that has not read report.md and every cited request
          // is refused once (Follow-ups M, item 4; `run/proxyLookup.ts`).
          if (
            Option.isSome(review) &&
            (yield* review.value.proxyNotLookedUp(caller.runId, {
              verdict: input.verdict,
              cause: null,
            }))
          )
            return yield* new ReviewVerdictRefused({
              reason: "invalid",
              detail: REPORT_NOT_READ,
            });
          const taken = yield* withTargetStore(
            stores,
            caller.targetId,
            (store) =>
              store.recordReportRunVerdict({
                runId: caller.runId,
                reportId: input.report_id,
                verdict: input.verdict,
                reason: input.notes,
                cause: null,
              }),
          ).pipe(
            Effect.mapError(
              (failure) =>
                new ReviewVerdictRefused(
                  failure._tag === "ReportRefused"
                    ? {
                        reason:
                          failure.reason === "run_closed" ||
                          failure.reason === "not_found"
                            ? "closed"
                            : "invalid",
                        detail: failure.detail,
                      }
                    : {
                        reason: "unavailable",
                        detail:
                          "this target's database could not be reached, so no verdict was taken",
                      },
                ),
            ),
          );
          if (Option.isSome(review))
            yield* review.value.verdictGiven(caller.runId);
          return {
            report_id: input.report_id,
            verdict: taken.verdict === "returned" ? "returned" : "accepted",
            replayed: taken.replayed,
            next: VERDICT_TAKEN_NEXT,
          } as const;
        }),
      }),
    );
  }),
);
