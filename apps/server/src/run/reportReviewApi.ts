/**
 * The report review service as its callers name it (findings loop F6b-1): the tag, what it
 * offers and its failures. Its own module, apart from `run/reportReview.ts`, for
 * `run/triageApi.ts`'s reason: the MCP toolkits name it, and the implementation imports the
 * supervisor, which imports the control plane, which builds those toolkits.
 */
import {
  MAX_REPORT_DISMISSALS,
  MAX_REPORT_RETURNS,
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
  StoredReport,
} from "../persistence/reportStore";
import type { AttemptCaller } from "../persistence/store";
import type { VerdictAsked } from "./proxyLookup";

/** The folder name a worker exports its proofs into, inside its attempt folder. */
export const PROOFS_FOLDER = "proofs";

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

/**
 * What a worker does when its wait ends without a verdict (findings loop F6c): end its
 * turn, and not its attempt. One sentence for every such answer.
 */
export const STILL_REVIEWING_NEXT =
  "End your turn now: stop, call no more tools, and do not call end_attempt — it is refused while your report is in flight. bit parks your attempt, keeps your intent for you, and wakes this same session with the verdict as its next message.";

/** The words `await_report_verdict` answers a report with. */
export const verdictAnswerOf = (
  report: StoredReport,
  dismissals: number,
  /** Which return or dismissal of its session it is; null when it is neither. */
  count: number | null = null,
  /** Its goal is in YOLO mode (round yolo1): bit tries a failed review again by itself. */
  inYolo = false,
): ReportVerdictAnswer => {
  const base = {
    reportId: report.reportId,
    state: report.state,
    notes: report.verdictReason,
    findingId: report.findingId,
    count:
      report.state === "returned" || report.state === "dismissed"
        ? count
        : null,
  };
  switch (report.state) {
    case "accepted":
      return {
        ...base,
        answer: "accepted",
        next: report.needsOperator
          ? `bit stored it as finding ${report.findingId ?? "?"}: returned ${String(MAX_REPORT_RETURNS)} times, it is kept for the operator to check, with the reviewer's last notes. End your attempt now with end_attempt, verdict "positive".`
          : `bit stored it as finding ${report.findingId ?? "?"}. End your attempt now with end_attempt, verdict "positive" (finding_result "confirmed", or left out), and marker_results as your report gave them.`,
      };
    case "returned":
      return {
        ...base,
        answer: "returned",
        next: `${report.decidedBy === "operator" ? "The operator" : "The reviewer"} returned it with the notes below. Fix each point — export any missing proof into ${PROOFS_FOLDER}/ — and call submit_report again under a new operation_id.`,
      };
    case "dismissed":
      return {
        ...base,
        answer: "dismissed",
        next:
          dismissals >= MAX_REPORT_DISMISSALS
            ? `The triager found the cited requests do not show the marker results you gave, and this is dismissal ${String(dismissals)} of ${String(MAX_REPORT_DISMISSALS)}: end your attempt with end_attempt, verdict "inconclusive" and inconclusive_reason "triage_dismissed".`
            : `The triager found the cited requests do not show the marker results you gave (dismissal ${String(dismissals)} of ${String(MAX_REPORT_DISMISSALS)}); its reason is below. Fix the evidence or the marker results and call submit_report again under a new operation_id.`,
      };
    /*
     * No verdict yet (findings loop F6c): the worker ends its **turn**, not its attempt.
     * Its attempt is parked — the intent stays its own — and bit wakes this same session
     * with the verdict. A review that failed is the same to the worker, answered at once:
     * the operator decides it, and the decision is what wakes it.
     */
    case "review_failed":
      // Given up in YOLO mode (round yolo1): no verdict comes, so the worker ends.
      if (report.uncheckedAt !== null)
        return {
          ...base,
          answer: "unchecked",
          notes: null,
          next: `No verdict will come: bit tried twice and could not check this report, and nobody else will. It confirms nothing. Do not submit it again. End your attempt now with end_attempt, verdict "inconclusive" and inconclusive_reason "tooling_failure", and say in handoff_summary what you found and that report ${report.reportId} is unchecked.`,
        };
      return {
        ...base,
        answer: "still_reviewing",
        notes: null,
        next: `No verdict yet: its ${report.stage === "triage" ? "triage" : "review"} could not be completed, so ${inYolo ? "bit tries it once more" : "the operator decides it"}. ${STILL_REVIEWING_NEXT}`,
      };
    case "received":
    case "triaging":
    case "reviewing":
      return {
        ...base,
        answer: "still_reviewing",
        notes: null,
        next: `No verdict yet: your report is still being ${report.state === "reviewing" ? "reviewed" : "triaged"}. ${STILL_REVIEWING_NEXT}`,
      };
  }
};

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
    /**
     * Whether a triager's or a reviewer's verdict is to be refused: the run's first verdict
     * call, of any kind, from a session that has not read the cited requests with a
     * successful proxy call — or, for `proxy_unreachable`, made no successful call but bit's
     * own — and, for the reviewer, report.md (Follow-ups F, A; Follow-ups J, R1-L2;
     * Follow-ups K; Follow-ups L; Follow-ups M, item 4; `proxyLookup.ts`). Never fails: a
     * session it cannot read is not refused.
     */
    readonly proxyNotLookedUp: (
      runId: string,
      asked: VerdictAsked,
    ) => Effect.Effect<boolean>;
    /** The operator's Re-run, Accept or Return on a report whose review failed. */
    readonly decide: (
      targetId: string,
      reportId: string,
      decision: ReportOperatorDecision,
    ) => Effect.Effect<ReportMove, ReportDecisionRefused>;
    /**
     * Runs a failed stage of a report once more, in YOLO mode (round yolo1): the first
     * failure is final. Whether it was started.
     */
    readonly tryOnceMore: (
      targetId: string,
      reportId: string,
    ) => Effect.Effect<boolean>;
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
  proxyNotLookedUp: () => Effect.succeed(false),
  decide: () =>
    Effect.fail(
      new ReportDecisionRefused({ reason: "busy", detail: NO_HARNESS }),
    ),
  tryOnceMore: () => Effect.succeed(false),
  checking: () => false,
  begin: Effect.void,
  holdMs: REPORT_VERDICT_HOLD_MS,
};
