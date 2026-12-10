/**
 * The report review service as its callers name it (findings loop F6b-1): the tag, what it
 * offers and its failures. Its own module, apart from `run/reportReview.ts`, for
 * `run/triageApi.ts`'s reason: the MCP toolkits name it, and the implementation imports the
 * supervisor, which imports the control plane, which builds those toolkits.
 */
import {
  REPORT_VERDICT_HOLD_MS,
  ReportDecisionRefused,
  type ReportAwaitAnswer,
  type ReportOperatorDecision,
  type ReportState,
} from "@bit/contracts";
import { Context, Effect, Layer, Schema } from "effect";

import type {
  ReportMove,
  ReportReceipt,
  ReportRefused,
  ReportSubmitInput,
} from "../persistence/reportStore";
import type { AttemptCaller } from "../persistence/store";

/** Every report id starts with it (`newReportId`): how the triager's tool tells one apart. */
export const REPORT_ID_PREFIX = "rpt_";

/** How long one triage run of a report may take: the F4 triager's budget. */
export const REPORT_TRIAGE_BUDGET_MS = 240_000;
/** How long one review run may take: a report and its proofs are more to read than a claim. */
export const REPORT_REVIEW_BUDGET_MS = 300_000;

/** A report call this process could not serve at all. */
export class ReportUnavailable extends Schema.TaggedError<ReportUnavailable>()(
  "ReportUnavailable",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What `await_report_verdict` answers. */
export interface ReportVerdictAnswer {
  readonly reportId: string;
  readonly answer: ReportAwaitAnswer;
  readonly state: ReportState;
  /** The reviewer's or the operator's notes, or the triager's reason for a dismissal. */
  readonly notes: string | null;
  /** The finding acceptance stored. */
  readonly findingId: string | null;
  /**
   * Which return or dismissal of its worker session this one is, 1 to 3 (F6b-2, A12 W7's
   * "returned by the reviewer · 1 of 3"); null for any other answer.
   */
  readonly count: number | null;
  /** What to do now, in a sentence or two. */
  readonly next: string;
}

export class ReportReview extends Context.Service<
  ReportReview,
  {
    /**
     * A worker's `submit_report`: its proof paths checked and copied into bit's own
     * snapshot, the report written `received`, and its triage started in the background.
     * Answers the receipt at once; the same operation id answers the same receipt.
     */
    readonly submit: (
      caller: AttemptCaller,
      input: ReportSubmitInput,
    ) => Effect.Effect<ReportReceipt, ReportRefused | ReportUnavailable>;
    /**
     * A worker's `await_report_verdict`: holds until the report is settled or
     * {@link holdMs} pass. A report a stage runs on with no check running in this process
     * gets a fresh one first (a restart's, or a check that died).
     */
    readonly awaitVerdict: (
      caller: AttemptCaller,
      reportId: string,
    ) => Effect.Effect<ReportVerdictAnswer, ReportRefused | ReportUnavailable>;
    /** A checker called `submit_verdict`: its run reads the verdict now, not at turn end. */
    readonly verdictGiven: (runId: string) => Effect.Effect<void>;
    /** The operator's Re-run, Accept or Return on a report whose review failed. */
    readonly decide: (
      targetId: string,
      reportId: string,
      decision: ReportOperatorDecision,
    ) => Effect.Effect<ReportMove, ReportDecisionRefused>;
    /** Whether a check of this report runs in this process now. */
    readonly checking: (reportId: string) => boolean;
    /**
     * Startup: closes the runs a stopped server left open, gives every report a stage runs
     * on a fresh check, copies the proofs of an accepted report that a stop caught before
     * they were copied, and has every intent a report holds looked at once.
     */
    readonly begin: Effect.Effect<void>;
    /** How long `await_report_verdict` holds, in milliseconds. */
    readonly holdMs: number;
  }
>()("bit/run/ReportReview") {
  /** A process with no harness: no report is checked; no worker runs to submit one. */
  static readonly unavailable: Layer.Layer<ReportReview> = Layer.sync(
    ReportReview,
    () => ReportReview.of(noReportReview),
  );
}

const NO_HARNESS =
  "this server has no agent harness, so there is no triager or reviewer to check a report with";

/** {@link ReportReview.unavailable}'s service. */
export const noReportReview: ReportReview["Service"] = {
  submit: () => Effect.fail(new ReportUnavailable({ detail: NO_HARNESS })),
  awaitVerdict: () =>
    Effect.fail(new ReportUnavailable({ detail: NO_HARNESS })),
  verdictGiven: () => Effect.void,
  decide: () =>
    Effect.fail(
      new ReportDecisionRefused({ reason: "busy", detail: NO_HARNESS }),
    ),
  checking: () => false,
  begin: Effect.void,
  holdMs: REPORT_VERDICT_HOLD_MS,
};
