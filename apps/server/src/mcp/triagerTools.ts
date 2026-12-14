/**
 * A triager's one tool (findings loop F4): `submit_verdict`.
 *
 * ## The grant is the tool list
 *
 * Served on its own endpoint (`triager/mcp`), whose middleware admits only a `triager`
 * credential — one minted per run of the triager on one claim, and revoked when the run
 * ends. The tool list is `@bit/prompts`' `ROLE_TOOLS.triager`: this tool and nothing else.
 * No task, no facts, no reads of the graph: a triager judges one claim against the proxy's
 * stored requests, which it reads through the harness's own MCP tooling. bit never talks to
 * the proxy.
 *
 * The verdict is written onto the run's own row, once, and only while that run is open
 * (`store.recordTriageVerdict`). The claim is settled by the triage service, which is told
 * here that a verdict is in ({@link Triage.verdictGiven}) so the worker's call does not wait
 * for the triager's closing words. A worker's credential presented here is refused `401`
 * before any tool list is produced: no worker can accept its own claim.
 */
import {
  MAX_TRIAGE_REASON_CHARS,
  TriageVerdict,
  TriagerCause,
  optionalNoneWord,
} from "@bit/contracts";
import { SUBMIT_VERDICT_DESCRIPTION } from "@bit/prompts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { McpInvocation } from "./invocation";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { PROXY_NOT_LOOKED_UP } from "../run/proxyLookup";
import { REPORT_ID_PREFIX, ReportReview } from "../run/reportReviewApi";
import { Triage } from "../run/triageApi";

export const SubmitVerdictArgs = Schema.Struct({
  observation_id: Schema.NonEmptyString.annotate({
    description: "The id you were given in your message.",
  }),
  verdict: TriageVerdict.annotate({
    description:
      "valid: the cited requests exist and show the claim. dismissed: they clearly do not. couldnt_check: you could not read the evidence.",
  }),
  reason: Schema.String.check(
    Schema.isMaxLength(MAX_TRIAGE_REASON_CHARS),
  ).annotate({
    description:
      "One or two sentences: what the cited requests show. For dismissed, name the request and what it shows instead; the worker is sent these words.",
  }),
  cause: optionalNoneWord(TriagerCause, {
    description:
      "With couldnt_check only, and then required: proxy_unreachable (the proxy's tools fail, or are still missing after you looked them up with your tool search, where you have one) or request_not_found.",
  }),
});

export const SubmitVerdictResult = Schema.Struct({
  observation_id: Schema.String,
  verdict: TriageVerdict,
  /** A second call: the first verdict stands and nothing was written again. */
  replayed: Schema.Boolean,
  next: Schema.String,
});

export class SubmitVerdictRefused extends Schema.TaggedError<SubmitVerdictRefused>()(
  "SubmitVerdictRefused",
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

export const SubmitVerdict = Tool.make("submit_verdict", {
  description: SUBMIT_VERDICT_DESCRIPTION,
  parameters: SubmitVerdictArgs,
  success: SubmitVerdictResult,
  failure: SubmitVerdictRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const TriagerToolkit = roleToolkit("triager", {
  submit_verdict: SubmitVerdict,
});

/** What a triager is told once its verdict is taken. */
export const VERDICT_TAKEN_NEXT =
  "Your verdict is recorded. Call no more tools: bit ends this session.";

/** A verdict write's failure, as the triager reads it. */
const verdictRefusal = (failure: {
  readonly _tag: string;
  readonly reason?: string;
  readonly detail?: string;
}): SubmitVerdictRefused =>
  new SubmitVerdictRefused(
    failure._tag === "TriageRefused" || failure._tag === "ReportRefused"
      ? {
          reason:
            failure.reason === "run_closed" || failure.reason === "not_found"
              ? "closed"
              : "invalid",
          detail: failure.detail ?? "no verdict was taken",
        }
      : {
          reason: "unavailable",
          detail:
            "this target's database could not be reached, so no verdict was taken",
        },
  );

export const TriagerToolkitLayer = TriagerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    // The triage service, when this process runs triage: told a verdict is in.
    const triage = yield* Effect.serviceOption(Triage);
    // The report review service (F6b-1), told a report's triage verdict is in.
    const review = yield* Effect.serviceOption(ReportReview);
    return TriagerToolkit.of(
      roleHandlers("triager", {
        submit_verdict: Effect.fn("submit_verdict")(function* (input) {
          const caller = yield* McpInvocation;
          if (caller._tag !== "triager")
            return yield* new SubmitVerdictRefused({
              reason: "unauthorized",
              detail:
                "submit_verdict is a triager's tool, and this credential is not a triager's; no verdict was taken",
            });
          // A report's triage (findings loop F6b-1): the same session, tool and verdicts,
          // written onto the report's run. Its claim id is the report's.
          const forReport = caller.triageId.startsWith(REPORT_ID_PREFIX);
          // A verdict — any verdict — from a session that has not read the cited
          // requests is refused once; for `proxy_unreachable` any successful call but
          // bit's own will do (Follow-ups F, A; Follow-ups J, R1-L2; Follow-ups K;
          // Follow-ups L; `run/proxyLookup.ts`).
          const notLookedUp = forReport
            ? Option.map(review, (each) => each.proxyNotLookedUp)
            : Option.map(triage, (each) => each.proxyNotLookedUp);
          if (
            Option.isSome(notLookedUp) &&
            (yield* notLookedUp.value(caller.runId, {
              verdict: input.verdict,
              cause: input.cause ?? null,
            }))
          )
            return yield* new SubmitVerdictRefused({
              reason: "invalid",
              detail: PROXY_NOT_LOOKED_UP,
            });
          const taken: {
            readonly verdict: typeof input.verdict;
            readonly replayed: boolean;
          } = yield* withTargetStore(stores, caller.targetId, (store) =>
            forReport
              ? store
                  .recordReportRunVerdict({
                    runId: caller.runId,
                    reportId: input.observation_id,
                    verdict: input.verdict,
                    reason: input.reason,
                    cause: input.cause ?? null,
                  })
                  .pipe(
                    // The first verdict stands: answered as it was taken.
                    Effect.map((each) => ({
                      verdict: each.verdict as typeof input.verdict,
                      replayed: each.replayed,
                    })),
                    Effect.mapError(verdictRefusal),
                  )
              : store
                  .recordTriageVerdict(caller, {
                    observationId: input.observation_id,
                    verdict: input.verdict,
                    reason: input.reason,
                    cause: input.cause ?? null,
                  })
                  .pipe(Effect.mapError(verdictRefusal)),
          ).pipe(
            Effect.mapError((failure) =>
              failure._tag === "SubmitVerdictRefused"
                ? failure
                : verdictRefusal(failure),
            ),
          );
          if (forReport) {
            if (Option.isSome(review))
              yield* review.value.verdictGiven(caller.runId);
          } else if (Option.isSome(triage))
            yield* triage.value.verdictGiven(caller.runId);
          return {
            observation_id: input.observation_id,
            verdict: taken.verdict,
            replayed: taken.replayed,
            next: VERDICT_TAKEN_NEXT,
          };
        }),
      }),
    );
  }),
);
