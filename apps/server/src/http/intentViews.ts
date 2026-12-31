/**
 * An intent as the Intents tab reads it (goal-loop slice 5a, H4–H4g): its chain, each
 * attempt with its outcome, handoff summary and the steers it received, its history, and the
 * conditions its outcome was tested under.
 *
 * Assembled from the store per goal — the goal's settings once (for the default worker), its
 * rounds once (for "round N") — then per intent: its attempts, observations, steers and
 * `intent.*` events. Nothing here is stored a second time: the history is the event log read
 * back into sentences, and an attempt's result is derived from its own observations.
 */
import { ATTEMPT_CHECKED_KIND } from "../persistence/attemptChecks";
import { LEAVE_KINDS } from "../persistence/goalLoopStore";
import { WAKE_WAITING_KIND, isParkedNow } from "../persistence/parked";
import { TRIAGE_HOLD_KIND } from "../persistence/triageStore";
import { holdsIntent, triageView } from "./triageViews";
import {
  type GoalSettings,
  type IntentCapacityWait,
  type IntentRunOrder,
  deriveIntentOutcome,
  type IntentAttemptView,
  type IntentHistoryEntry,
  type IntentView,
  type IntentMarkerView,
  type LinkedIntentView,
  type IntentWorker,
  type IntentParkedView,
  type IntentReportView,
  type Observation,
  type ObservationOutcome,
  type ReportReviewFailedView,
} from "@bit/contracts";
import {
  CHAIN_REFUSED_KIND,
  FALLBACK_RUNS_KIND,
  FALLBACK_SKIPPED_KIND,
  RefusedWorker,
  WORKER_REFUSED_MARK,
  isRefused,
  inconclusiveReasonWords,
  intentHeldWords,
  isSideQuest,
  intentInconclusiveReason,
  settledByResultOnly,
} from "@bit/contracts";
import { Effect, Option, Schema } from "effect";

import { attemptEndFacts, intentResultOf } from "../briefing/intentResult";

import { observationConditions } from "../mcp/attemptReads";
import {
  handOffAskedAt,
  type AttemptCompactions,
} from "../persistence/compactionStore";
import type { StoredNeedsYou } from "../persistence/needsYou";
import { windDownEndOfRow } from "../persistence/windDownStore";
import { goalAgentStopAction } from "../plan/criticalQuestion";
import {
  type AttemptRow,
  definitionOfWorker,
  type ObservationStore,
  roundIdFromScope,
  type StoredIntent,
  workerAsStarted,
} from "../persistence/store";
import {
  sentBackCounts,
  type ReportWake,
  type StoredReport,
} from "../persistence/reportStore";
import {
  attemptEndOf,
  attemptPill,
  attemptRunStatus,
  effectiveChain,
  isDismissedResult,
  countedOutcome,
  positiveVerdictVoided,
  storedMarkerResults,
  withIntentSuggestion,
} from "../run/workerChain";
import { inBrackets } from "../run/sentences";

type Store = ObservationStore["Service"];

/** What a report's view reads of an attempt: where it stands in the intent's list. */
type ToldAttempt = Pick<AttemptRow, "id" | "chain_index">;

/**
 * An intent's reports as the goal page carries them (findings loop F6b-2, A9b K3–K3c), in
 * the order given: each returned or dismissed one numbered within its worker session ("1
 * of 3") by {@link sentBackCounts}, the one count. An operator's Return has no number, and
 * neither has an accepted report: the page never shows one for it (F6b-2 review 1, n8).
 */
export const intentReportViews = (
  reports: readonly StoredReport[],
  /** The intent's attempts, oldest first: which one was told a sent-back report. */
  attempts: readonly ToldAttempt[] = [],
  /** The verdicts bit owed or owes on them (findings loop F6c). */
  wakes: readonly ReportWake[] = [],
): IntentReportView[] => {
  const counts = sentBackCounts(reports);
  return reports.map((report) => {
    const sentBack =
      report.state === "returned" || report.state === "dismissed";
    const count = sentBack
      ? (counts.get(report.reportId)?.count ?? null)
      : null;
    /*
     * Who was told (F6c): the attempt the verdict's wake was delivered to — its own
     * worker's wait, the parked session bit reopened, or a fresh worker — or nobody yet,
     * and then it is owed to the intent's next worker. A report with **no** wake row was
     * sent back before bit kept one (pre-F6c): bit delivers only what `report_wakes`
     * holds, so it is owed to nobody, and not said to be (Follow-ups L, fuk R1-n3).
     */
    const wake = wakes.find((each) => each.reportId === report.reportId);
    const toldAt =
      wake?.deliveredTo == null
        ? -1
        : attempts.findIndex((row) => row.id === wake.deliveredTo);
    const told =
      wake?.deliveredTo == null || wake.deliveredBy === null
        ? null
        : {
            attemptId: wake.deliveredTo,
            number: toldAt + 1,
            chainIndex: attempts[toldAt]?.chain_index ?? null,
            by: wake.deliveredBy,
          };
    return {
      ...(sentBack ? { toldAttempt: told } : {}),
      ...(sentBack && told === null && wake !== undefined
        ? { verdictOwed: true as const }
        : {}),
      ...(report.uncheckedAt === null
        ? {}
        : { uncheckedAt: report.uncheckedAt }),
      reportId: report.reportId,
      attemptId: report.attemptId,
      state: report.state,
      stage: report.stage,
      count,
      notes: report.verdictReason,
      decidedBy: report.decidedBy,
      needsOperator: report.needsOperator,
      findingId: report.findingId,
      submittedAt: report.createdAt,
      updatedAt: report.settledAt ?? report.updatedAt,
    };
  });
};

const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  completed_positive: "Positive",
  completed_inconclusive: "Inconclusive",
  completed_negative: "Negative",
};

const workerName = (index: unknown): string =>
  typeof index === "number" ? `Worker ${String(index + 1)}` : "A worker";

const field = (payload: unknown, key: string): unknown =>
  payload !== null && typeof payload === "object"
    ? (payload as Record<string, unknown>)[key]
    : undefined;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/**
 * Why a chain left its intent open under {@link TRIAGE_HOLD_KIND}, as its history says it
 * (F5 review 1, L1; F6b-2 review 1, L4). What holds it is said as what it is:
 *
 * - a positive the triager has not checked, or the result the attempt ended with: the
 *   operator may Re-triage it or decide — the only case that wording is true of;
 * - a report that could not be checked — its triage or its review failed — and waits for
 *   the operator, who decides it on its card: no re-triage moves it;
 * - a report still under review: nothing is asked of anyone.
 */
/**
 * A stopped chain's `why` as a line ends it: a bracket that closes on a full stop, as rows
 * recorded before R2-n4 hold ("… (The agent 'worker-plain' is a challenger agent, not a
 * worker.)"), loses that stop, so the line never reads ".).".
 */
const stoppedWhy = (why: string | null): string | null =>
  why === null ? null : why.replace(/\.\)$/u, ")");

const triageHoldWords = (
  payload: unknown,
  /**
   * The reports whose review has failed **by now** (F6b-2 review 2, n5): one that was
   * still under review when the hold was recorded and has failed since waits for the
   * operator, and the line says so rather than "Nothing is asked of you".
   */
  failedNow: ReadonlySet<string> = new Set(),
): string => {
  const ids = (key: string): string[] => {
    const list = field(payload, key);
    return Array.isArray(list)
      ? list.filter((each): each is string => typeof each === "string")
      : [];
  };
  const withOperator = [
    ...new Set([
      ...ids("reportsWithOperator"),
      ...ids("reports").filter((id) => failedNow.has(id)),
    ]),
  ];
  const reviewing = ids("reports").filter((id) => !withOperator.includes(id));
  const positives = ids("triages").length > 0 || ids("reports").length === 0;
  const named = (list: readonly string[]): string =>
    `${list.length === 1 ? "report" : "reports"} ${list.join(", ")}`;
  const one = withOperator.length === 1;
  const parts: string[] = [];
  if (positives)
    parts.push(
      `${field(payload, "result") === true ? "the result it ended with" : "a positive it recorded"} has not been checked by the triager`,
    );
  if (withOperator.length > 0)
    parts.push(
      `${named(withOperator)} could not be checked and ${one ? "waits" : "wait"} for your decision`,
    );
  if (reviewing.length > 0)
    parts.push(
      `${named(reviewing)} ${reviewing.length === 1 ? "is" : "are"} still under review`,
    );
  const until = [
    ...(positives ? ["that check is made"] : []),
    ...(withOperator.length > 0 ? [`you decide ${one ? "it" : "them"}`] : []),
    ...(reviewing.length > 0
      ? [
          `${reviewing.length === 1 ? "its verdict is" : "their verdicts are"} in`,
        ]
      : []),
  ];
  const act = [
    ...(positives ? ["Re-triage it, or decide yourself."] : []),
    ...(withOperator.length > 0
      ? [
          `Re-run ${one ? "its check" : "their checks"}, or decide ${one ? "it" : "them"} yourself, on ${one ? "its card" : "their cards"}.`,
        ]
      : []),
    ...(positives || withOperator.length > 0
      ? []
      : ["Nothing is asked of you."]),
  ];
  return `Its worker finished, and ${parts.join(", and ")}, so the intent stays open: no outcome is recorded until ${until.join(" and ")}. ${act.join(" ")}`;
};

/**
 * A chain event's skipped workers, each as "worker N was skipped: why" — and, from the
 * completed event, its failed ones as "worker N failed: why" (5a review 4, nit 4) — in
 * worker order.
 */
const isRefusedWorker = Schema.is(RefusedWorker);
/** Who refused, from a `intent.chain.refused` event. */
const refusedIn = (payload: unknown): readonly RefusedWorker[] => {
  const list = field(payload, "refused");
  return Array.isArray(list) ? list.filter(isRefusedWorker) : [];
};
/** "Worker 1", "Worker 1 and Worker 2", "Worker 1, Worker 2 and Worker 3". */
const listed = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

const skippedOf = (payload: unknown): string[] => {
  const entries = (key: "skipped" | "failed", verb: string) => {
    const list = field(payload, key);
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: unknown) => {
      const index = field(entry, "index");
      if (typeof index !== "number") return [];
      // A reason that ends its own sentence would end this one twice (fix 1, L5).
      const reason =
        text(field(entry, "reason"))?.replace(/[.\s]+$/, "") ?? null;
      return [
        {
          index,
          line: `worker ${String(index + 1)} ${verb}${reason === null || reason === "" ? "" : `: ${reason}`}`,
        },
      ];
    });
  };
  return [...entries("failed", "failed"), ...entries("skipped", "was skipped")]
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.line);
};

/** One `intent.*` event as a history line, or `undefined` for one the tab does not show. */
export const historyLine = (
  event: {
    readonly kind: string;
    readonly payload: unknown;
    readonly recordedAt: number;
    readonly callerScope: string | null;
  },
  roundNumber: (roundId: string) => number | null,
  /**
   * For a handoff: whether the chain stopped before another worker started (fix 2 nit),
   * so the line does not promise a next worker that never ran.
   */
  chainStoppedAfter = false,
  /** "Worker 2" for an attempt (slice 6a's lines), or null when it is not known. */
  workerOf: (attemptId: string) => string | null = () => null,
  /**
   * The intent's goal has ended (goal port W1, B1 review nit): nothing checks it again, so a
   * refused dispatch's line does not promise a next check.
   */
  goalEnded = false,
  /**
   * The planner proposed it as a side-quest (findings loop F8b): its adding reads as the
   * proposal it was, not as a promotion.
   */
  sideQuest = false,
  /** The intent's reports whose review has failed and waits for the operator, now. */
  reportsFailedNow: ReadonlySet<string> = new Set(),
): IntentHistoryEntry | undefined => {
  const at = event.recordedAt;
  const operator = event.callerScope?.endsWith("/operator") ?? false;
  /** Decided for the operator by an agent of a round (round yolo1), not by them. */
  const forYou = roundIdFromScope(event.callerScope) !== undefined;
  const who = forYou ? ("planner" as const) : ("you" as const);
  const payload = event.payload;
  switch (event.kind) {
    case "intent.added": {
      if (operator) return { at, who: "you", text: "Added it." };
      return {
        at,
        who: "planner",
        text: sideQuest ? "Proposed it as a side-quest." : "Promoted it.",
      };
    }
    case "intent.approved":
      return {
        at,
        who,
        text: forYou ? "Approved it for you (YOLO mode)." : "Approved it.",
      };
    case "intent.resume_queued":
      return { at, who: "planner", text: "Resumed it for you (YOLO mode)." };
    case "intent.rejected":
      return {
        at,
        who,
        // Closed while still proposed, it was declined (F8b): the one word for a proposal.
        text: `${field(payload, "from") === "proposed" ? "Declined" : "Rejected"} it${forYou ? " for you (YOLO mode)" : ""}: ${text(field(payload, "reason")) ?? "no reason recorded"}`,
      };
    case "intent.abandoned":
      return {
        at,
        who: "you",
        text: `Abandoned it${text(field(payload, "reason")) === null ? "" : `: ${String(field(payload, "reason"))}`} (before outcomes existed).`,
      };
    case "intent.reopened":
      return {
        at,
        who,
        text: forYou
          ? "Reopened it: decided otherwise than the main agent before it (YOLO mode)."
          : "Reopened it.",
      };
    case "intent.reopened_without_outcome":
      return {
        at,
        who: "loop",
        text: "No observation was recorded; reopened when outcomes were introduced.",
      };
    case "intent.worker_suggested": {
      const worker = field(payload, "worker") as IntentWorker | undefined;
      const why = text(worker?.why);
      return {
        at,
        who: "you",
        // A custom worker definition is named (slice 5b); bit's own `worker` is not. The
        // pill goes as itself, for the browser to say in its labels (goal port P6, Q2).
        text: `Suggested ${worker === undefined ? "a worker" : "{pill}"} as a worker${worker !== undefined && worker.definitionId !== "worker" ? ` (${worker.definitionId})` : ""}${why === null ? "." : `: ${why}`}`,
        ...(worker === undefined ? {} : { pill: worker.pill }),
      };
    }
    case "intent.closed_by_planner": {
      const round = text(field(payload, "roundId"));
      const number = round === null ? null : roundNumber(round);
      return {
        at,
        who: "planner",
        text: `${field(payload, "withdrawn") === true ? "Withdrew it before it started" : "Closed it instead of promoting it"}${number === null ? "" : ` in round ${String(number)}`}.`,
      };
    }
    case "intent.handoff": {
      const state = field(payload, "state");
      // A summary taken while a positive of the attempt waited for triage (findings loop
      // F4): the attempt did not end "without a positive result" — nobody knows yet — and
      // no next worker continues from it unless the positive is dismissed (found live, F4
      // fix round 1).
      if (field(payload, "heldByTriage") === true)
        return {
          at,
          who: "loop",
          text:
            state === "stored"
              ? `${workerName(field(payload, "index"))} wrote a handoff summary while its positive waits for triage; a next worker gets it only if that positive is dismissed.`
              : `${workerName(field(payload, "index"))} wrote no handoff summary while its positive waits for triage ${inBrackets(text(field(payload, "reason")) ?? "none was written")}.`,
        };
      // Wound down for its own compactions (findings loop PC): bit ended it, so the next
      // worker starts in a fresh conversation.
      if (field(payload, "from") === "compactions") {
        const how =
          field(payload, "forceStopped") === true
            ? "was force-stopped when its wind-down ran out"
            : "wound down";
        return {
          at,
          who: "loop",
          text:
            state === "stored"
              ? `${workerName(field(payload, "index"))} ${how}: its session had compacted again after bit asked it to hand off. Its answer is its handoff summary${chainStoppedAfter ? "." : "; the next worker continues from it in a fresh session."}`
              : `${workerName(field(payload, "index"))} ${how}: its session had compacted again after bit asked it to hand off. No handoff summary ${inBrackets(text(field(payload, "reason")) ?? "none was written")}${chainStoppedAfter ? "." : ", so the next worker reads its attempt instead."}`,
        };
      }
      return {
        at,
        who: "loop",
        text:
          state === "stored"
            ? `${workerName(field(payload, "index"))} ended without a positive result and wrote a handoff summary${chainStoppedAfter ? "." : "; the next worker continues from it."}`
            : `${workerName(field(payload, "index"))} ended without a positive result; no handoff summary ${inBrackets(text(field(payload, "reason")) ?? "none was written")}${chainStoppedAfter ? "." : ", so the next worker reads its attempt instead."}`,
      };
    }
    case "intent.attempt_ended": {
      // Its worker ended it with end_attempt (bug-forge C3): the verdict is the worker's.
      const verdict = text(field(payload, "verdict"));
      const worker = workerName(field(payload, "index"));
      // Why an Inconclusive end is inconclusive (findings loop F1), when it named a reason.
      const why = inconclusiveReasonWords(field(payload, "inconclusiveReason"));
      // Positives of the intent that were unchecked when it ended (findings loop F4): the
      // intent was held open, so a Positive end did not complete it (F4 review 1, N1).
      const awaiting = field(payload, "awaitingTriage");
      // Reports of the intent that held it too (F6b-2 review 1, L4): one under review, or
      // one waiting for the operator — said as that, never as a positive awaiting triage.
      const byReports = field(payload, "heldByReports");
      const count = (key: string): number => {
        const value = field(byReports, key);
        return typeof value === "number" ? value : 0;
      };
      const heldWords = intentHeldWords(
        typeof awaiting === "number" ? awaiting : 0,
        {
          underReview: count("underReview"),
          withOperator: count("withOperator"),
        },
        "operator",
      );
      const held = heldWords !== undefined;
      return {
        at,
        who: "loop",
        text:
          verdict === null
            ? // Whose wind-down it was (PC review 1, PC-4): bit's own, for the session's
              // compactions, goes straight on to the next worker.
              field(payload, "windDownWhy") === "compactions"
              ? `${worker} ended its attempt without a verdict, with a handoff summary: bit ended the attempt for its compactions, not the goal. The next worker, if the chain has one, starts now.`
              : `${worker} ended its attempt without a verdict while the goal wound down, with a handoff summary.`
            : `${worker} ended its attempt: ${verdict.charAt(0).toUpperCase()}${verdict.slice(1)}${why === undefined ? "" : ` ${inBrackets(why)}`}${
                held
                  ? `; ${heldWords}.`
                  : verdict === "positive"
                    ? ", which completes the intent."
                    : "."
              }`,
      };
    }
    case "intent.worker_failed":
      return {
        at,
        who: "loop",
        text: `${workerName(field(payload, "index"))} failed ${inBrackets(text(field(payload, "reason")) ?? "a harness error")}; not a result, so the chain went on to the next worker.`,
      };
    case "intent.worker_skipped":
      return {
        at,
        who: "loop",
        text: `${workerName(field(payload, "index"))} could not start ${inBrackets(text(field(payload, "reason")) ?? "no reason given")} and was skipped.`,
      };
    case "intent.chain.paused":
      return {
        at,
        who: "loop",
        text:
          field(payload, "goalEnded") === true
            ? `The chain stopped: ${stoppedWhy(text(field(payload, "why"))) ?? "the goal ended"}. It keeps no outcome: the workers that ran did not finish its chain.`
            : // Stopped by the operator while its first worker started (goal port D1): nothing
              // ran, and Plan automatically leaves it until the operator runs it again.
              field(payload, "startStopped") === true
              ? `You stopped its worker while it started${stopReasonWords(text(field(payload, "stopReason")))}; nothing ran. It is open again, and Plan automatically leaves it to you: Run this intent starts it.`
              : `The chain stopped: ${stoppedWhy(text(field(payload, "why"))) ?? "its attempt did not finish"}${stopReasonWords(text(field(payload, "stopReason")))}. It is open again; Resume in another worker… carries it on.${
                  // A parked worker that could not be woken (F6c): its verdict is owed.
                  field(payload, "unwakeable") === true
                    ? " The worker you start is told the verdict with its first message."
                    : ""
                }`,
      };
    // Its worker's turn ended while its report was in flight (findings loop F6c).
    case "intent.chain.parked": {
      const report = text(field(payload, "reportId")) ?? "its report";
      const where =
        field(payload, "decided") === true
          ? `the verdict on its report ${report} had not reached it`
          : field(payload, "withOperator") === true
            ? `its report ${report} waits for you (its review failed)`
            : `its report ${report} is being checked`;
      // How its run had settled (F6c fix 1, n1): a session that died or was cut off did
      // not end its turn to wait. Absent on a row from before the status was recorded.
      const status = text(field(payload, "status"));
      const worker = workerName(field(payload, "index"));
      const how =
        status === "uncertain"
          ? `${worker}'s session ended without bit learning how its last turn went, while ${where}. bit parked the attempt`
          : status === "interrupted"
            ? `${worker} was cut off while ${where}. bit parked the attempt`
            : status === "failed"
              ? `${worker}'s turn failed while ${where}. bit parked the attempt`
              : `${worker}'s turn ended while ${where}, so bit parked the attempt`;
      return {
        at,
        who: "loop",
        text: `${how}: it keeps the intent, takes no place under Run at most, and bit wakes its session with the verdict.`,
      };
    }
    case "intent.chain.wound_down": {
      // Its goal's pause held it (slice 6d): a wound-down attempt, or a worker that finished
      // before the pause whose next worker did not start. It keeps its place in the chain.
      const why = text(field(payload, "why"));
      const event =
        why === "ended"
          ? "the goal ended"
          : why === "completed"
            ? "the goal was completed"
            : "the goal was paused";
      const worker = workerName(field(payload, "workerIndex"));
      // How its run ended (bug-forge B fix 1, M1): a server stop is not a wind-down.
      const end = text(field(payload, "end"));
      const how =
        end === "server_stopped"
          ? `The server stopped while its worker wound down (${event}); whether its last tool calls took effect is unknown`
          : end === "lost"
            ? `Its worker's session ended while it wound down (${event}); whether its last tool calls took effect is unknown`
            : field(payload, "forceStopped") === true || end === "force_stopped"
              ? field(payload, "refused") === true
                ? `Its worker's harness would not take the wind-down request, and it was force-stopped when the wind-down ran out (${event})`
                : `Its worker was force-stopped when the wind-down ran out (${event})`
              : end === "stopped"
                ? `Its worker was stopped before it answered the wind-down request (${event})`
                : `Its worker wound down (${event})`;
      return {
        at,
        who: "loop",
        text:
          field(payload, "woundDown") === true
            ? `${how}. It is open again and keeps its place: ${why === "paused" || why === null ? `when the goal resumes, ${worker} starts a new attempt from it` : "its chain does not go on"}.`
            : `${event.charAt(0).toUpperCase()}${event.slice(1)} as the chain moved on, so ${worker} did not start. It is open again and keeps its place: ${worker} starts when the goal resumes.`,
      };
    }
    case "intent.chain.no_result": {
      // A report was recorded, and its verdict (F6c fix 1, n4): only no outcome was.
      const report = text(field(payload, "reportId"));
      return {
        at,
        who: "loop",
        text:
          report === null
            ? "Its last worker ended and nothing was recorded, so there is no outcome to derive; it is open again."
            : `Its last worker ended with no outcome to derive: its report ${report} was ${field(payload, "verdict") === "dismissed" ? "dismissed" : "returned"}, and no worker took the verdict up. It is open again.${goalEnded ? "" : " The next worker you start on it is told the verdict with its first message."}`,
      };
    }
    // What was found of a worker's run (round workerfb1).
    case ATTEMPT_CHECKED_KIND: {
      const worker = workerName(field(payload, "index"));
      const words = text(field(payload, "words")) ?? "no reason given";
      const quote = text(field(payload, "quote"));
      switch (field(payload, "answer")) {
        case "refused":
          return {
            at,
            who: "loop",
            text: `${worker} was refused ${inBrackets(
              field(payload, "by") === "filter"
                ? `a safety filter stopped it: ${words}`
                : `its model declined part of the test: ${words}`,
            )}${quote === null ? "" : `. In its words: “${quote.replace(/[.\s]+$/u, "")}”`}. What it did not find is no answer.`,
          };
        case "not_checked":
          return {
            at,
            who: "loop",
            text: `${worker} was not checked for a refusal ${inBrackets(words)}; its answer stands.`,
          };
        default:
          return {
            at,
            who: "loop",
            text: `${worker}'s run was read for a refusal: there was none.`,
          };
      }
    }
    case FALLBACK_RUNS_KIND:
      return {
        at,
        who: "loop",
        text: `${workerName(field(payload, "index"))}, the fallback worker, runs: ${text(field(payload, "why")) ?? "no reason given"}.`,
      };
    case FALLBACK_SKIPPED_KIND:
      return {
        at,
        who: "loop",
        text: `The fallback worker did not run: ${text(field(payload, "why")) ?? "no reason given"}.`,
      };
    // No answer that counts, for refusals: never "stopped", which is the operator's word.
    case CHAIN_REFUSED_KIND: {
      // One worker may have been refused more than once: a Resume starts it again.
      const refused = [
        ...new Set(
          refusedIn(payload).map((each) => `Worker ${String(each.index + 1)}`),
        ),
      ];
      return {
        at,
        who: "loop",
        text: `No answer: ${refused.length === 0 ? "its workers were" : `${listed(refused)} ${refused.length === 1 ? "was" : "were"}`} refused, and nothing recorded counts as an answer. It is open again and waits for a decision.`,
      };
    }
    // A positive of it has not been checked (findings loop F4): the chain reached its end
    // and no outcome is recorded until that positive's triage is settled.
    case TRIAGE_HOLD_KIND:
      return {
        at,
        who: "loop",
        // What is unchecked is said as what it is (F5 review 1, L1): the result the
        // attempt ended with, when that is what holds the intent.
        text: triageHoldWords(payload, reportsFailedNow),
      };
    case "intent.dispatch.refused":
      // Plan automatically could not start it (goal port B1): bit's sentence names the
      // instance; the loop tries again on its next check, and records it again only if the
      // sentence changes.
      return {
        at,
        who: "loop",
        text: `Plan automatically could not start it: ${(text(field(payload, "detail")) ?? "its worker could not start").replace(/[.\s]+$/u, "")}.${goalEnded ? "" : " It tries again on its next check."}`,
      };
    // A parked worker's wake could not start and is tried again (F6c fix 1, L2).
    case WAKE_WAITING_KIND:
      return {
        at,
        who: "loop",
        text: `bit could not wake its parked worker with the verdict yet: ${(text(field(payload, "detail")) ?? "its session could not be started").replace(/[.\s]+$/u, "")}.${goalEnded ? "" : " It tries again by itself."}`,
      };
    case "intent.chain.start_refused":
      return {
        at,
        who: "loop",
        text: `A worker could not start ${inBrackets(text(field(payload, "reason")) ?? "refused")}; it is open again.`,
      };
    case "intent.completed": {
      const outcome = text(field(payload, "outcome"));
      const words = OUTCOME_WORDS[outcome ?? ""] ?? outcome ?? "?";
      const ran = field(payload, "ran");
      const of = field(payload, "of");
      const skipped = skippedOf(payload);
      // A constraint ended the chain (ST3c, item 13): no later worker ran, and why.
      const prohibited = field(payload, "constraintProhibited");
      if (typeof prohibited === "string")
        return {
          at,
          who: "loop",
          text: `Completed · ${words} — the chain ended early: its worker ended inconclusive because ${prohibited === "" ? "a constraint" : `constraint ${prohibited}`} prohibits the only way on, and every later worker would meet the same rule${typeof ran === "number" && typeof of === "number" ? ` (${String(ran)} of ${String(of)} workers ran)` : ""}. It may be explored again once the constraint is retired; every worker session was ended.`,
        };
      const settled =
        field(payload, "settledByFallback") === true
          ? " The fallback worker tested the whole question and answered no, which settles it over the inconclusive end before it."
          : "";
      // A partial chain says how much of it ran (fix 2, M-1).
      if (typeof ran === "number" && typeof of === "number" && ran < of) {
        return {
          at,
          who: "loop",
          text: `Completed · ${words} — ${String(ran)} of ${String(of)} workers ran${skipped.length === 0 ? "" : `; ${skipped.join("; ")}`}. Its outcome derived from the observations of the workers that ran; every worker session was ended.${settled}`,
        };
      }
      // Completed by an acceptance its parked worker could not be told (F6c fix 1, n7).
      const notWoken = field(payload, "notWoken");
      return {
        at,
        who: "loop",
        text: `Completed · ${words}: its outcome derived from its observations; every worker session was ended.${settled}${
          notWoken === undefined || notWoken === null
            ? ""
            : ` Its parked worker was not woken with the verdict on ${text(field(notWoken, "reportId")) ?? "its report"} (accepted): it could not be started ${inBrackets(text(field(notWoken, "why")) ?? "its session could not be reopened")}. The acceptance completed the intent all the same; the worker had only its own end left to give.`
        }`,
      };
    }
    case "intent.chain.none_ran": {
      const skipped = skippedOf(payload);
      return {
        at,
        who: "loop",
        text: `No worker of its chain could start${skipped.length === 0 ? "" : ` (${skipped.join("; ")})`}, so there is no outcome; it is open again.`,
      };
    }
    case "intent.released":
      return {
        at,
        who: "loop",
        text: "A restart found its claim held by an attempt that had not finished; it is open again.",
      };
    /* ── The goal agent's (slice 6a) ── */
    case "intent.goal_message": {
      const worker =
        workerOf(text(field(payload, "attemptId")) ?? "") ?? "a worker";
      return {
        at,
        who: "goal_agent",
        // The session as the design names a goal chat (bug-forge C2 fix 2, N3): by its
        // label, never its raw id. bit keeps no title of its own for a session, so the
        // label is "the goal chat"; the record's `goalSessionId` still says which.
        text: `Messaged ${worker} from the goal chat${field(payload, "critical") === true ? ", with your approval" : ""}.`,
      };
    }
    case "intent.critical_action.requested": {
      const worker =
        workerOf(text(field(payload, "attemptId")) ?? "") ?? "a worker";
      const why = text(field(payload, "why")) ?? "";
      return {
        at,
        who: "goal_agent",
        text:
          field(payload, "kind") === "stop"
            ? `Asked you to stop ${worker}: ${why}`
            : `Asked you to approve a critical message to ${worker}: ${why}`,
      };
    }
    case "intent.critical_action.settled": {
      const worker =
        workerOf(text(field(payload, "attemptId")) ?? "") ?? "a worker";
      const stop = field(payload, "kind") === "stop";
      const outcome = text(field(payload, "outcome"));
      switch (field(payload, "state")) {
        case "approved":
          // An approval whose outcome bit could not confirm says so (fix 4, F1): an
          // operator reading "Approved" might approve a re-ask, and send it twice.
          return {
            at,
            who: "you",
            text: isUncertainOutcome(outcome)
              ? stop
                ? `Approved stopping ${worker} at the goal agent's request — stop uncertain: bit could not confirm it was stopped. Check its attempt before asking it to stop again.`
                : `Approved the goal agent's critical message to ${worker}, once — delivery uncertain: bit could not confirm the message reached the worker. It may have; check the worker before approving it again.`
              : stop
                ? `Stopped ${worker} at the goal agent's request.`
                : `Approved the goal agent's critical message to ${worker}, once.`,
          };
        case "read_only":
          return {
            at,
            who: "you",
            text: `Chose read-only instead of the goal agent's critical message to ${worker}; nothing was sent.`,
          };
        case "denied":
          return {
            at,
            who: "you",
            text: stop
              ? `Did not stop ${worker}${outcome === null ? "" : `: ${outcome}`}.`
              : `Did not approve the goal agent's critical message to ${worker}${outcome === null ? "" : `: ${outcome}`}; nothing was sent.`,
          };
        case "dismissed":
          return {
            at,
            who: "you",
            text: stop
              ? `Put away the goal agent's request to stop ${worker}; nothing was stopped.`
              : `Put away the goal agent's critical message to ${worker}; nothing was sent.`,
          };
        default:
          return {
            at,
            who: "loop",
            text: `The goal agent's ${stop ? "request to stop" : "critical message to"} ${worker} was withdrawn${outcome === null ? "" : ` (${outcome.replace(/^withdrawn: /, "")})`}.`,
          };
      }
    }
    default:
      return undefined;
  }
};

/**
 * Who started an attempt, for its History line (bug-forge C2): the loop when it started it
 * by itself (automatic dispatch, a resume after a pause) or when the chain moved on to its
 * next worker; otherwise the operator — Run this intent (`POST /runs`) and Resume in
 * another worker… are theirs. An attempt from before worker chains (no chain index) was the
 * operator's too: nothing else started one then.
 */
export const attemptStartedBy = (row: {
  readonly started_automatically: number;
  readonly chain_index: number | null;
  readonly resumed_from: string | null;
}): "you" | "loop" =>
  row.started_automatically === 1 ||
  ((row.chain_index ?? 0) > 0 && row.resumed_from === null)
    ? "loop"
    : "you";

/** The `intent.*` events that move an intent's status (goal-loop slice 5b). */
const STATUS_EVENTS: ReadonlySet<string> = new Set([
  "intent.added",
  "intent.approved",
  "intent.rejected",
  "intent.reopened",
  "intent.reopened_without_outcome",
  "intent.abandoned",
  "intent.closed_by_planner",
  "intent.completed",
  "intent.released",
  "intent.chain.paused",
  "intent.chain.wound_down",
  "intent.chain.no_result",
  CHAIN_REFUSED_KIND,
  "intent.chain.none_ran",
  "intent.chain.start_refused",
  TRIAGE_HOLD_KIND,
]);

/**
 * When an intent's status last changed (goal-loop slice 5b, Recent intent changes): its
 * creation, its last status-moving event, or a claim — the first attempt of each chain run,
 * or an attempt outside a chain. A later worker of a running chain is not a change: the
 * intent was claimed already.
 */
const statusChangedAt = (
  intent: StoredIntent,
  events: readonly { readonly kind: string; readonly recordedAt: number }[],
  attempts: readonly {
    readonly started_at: number;
    readonly chain_run: number | null;
  }[],
): number => {
  let latest = intent.createdAt;
  for (const event of events)
    if (STATUS_EVENTS.has(event.kind) && event.recordedAt > latest)
      latest = event.recordedAt;
  const seenRuns = new Set<number>();
  for (const row of [...attempts].sort((a, b) => a.started_at - b.started_at)) {
    if (row.chain_run !== null) {
      if (seenRuns.has(row.chain_run)) continue;
      seenRuns.add(row.chain_run);
    }
    if (row.started_at > latest) latest = row.started_at;
  }
  return latest;
};

/** An attempt's own result: the derivation over its observations, as one outcome. */
const resultOf = (
  observations: readonly Observation[],
): ObservationOutcome | null => {
  const derived = deriveIntentOutcome(
    observations.map((observation) => observation.outcome),
  );
  return derived === null
    ? null
    : derived === "completed_positive"
      ? "positive"
      : derived === "completed_inconclusive"
        ? "inconclusive"
        : "negative";
};

/**
 * Each waiting intent's place in the order Plan automatically starts them, 1 for the next,
 * and the round that set that order (round intentorder): `runOrder`, which dispatch starts
 * them by. Only while the goal runs with Plan automatically on; empty otherwise, where no
 * Open intent starts by itself.
 */
export const intentPlaces = (store: Store, goalId: string) =>
  Effect.gen(function* () {
    const none = { places: new Map<string, number>(), order: undefined };
    const goal = yield* store.loadGoal(goalId);
    if (goal === undefined || goal.status !== "running") return none;
    const { settings } = yield* store.goalSettings(goalId);
    if (!settings.planAutomatically) return none;
    const { waiting, order } = yield* store.runOrder(goalId);
    const listed = new Set(order?.intentIds ?? []);
    return {
      places: new Map(
        waiting.map((intent, at) => [intent.intentId, at + 1] as const),
      ),
      // The reason stands beside the places: not while only a proposed one is listed.
      order:
        order !== undefined && waiting.some((each) => listed.has(each.intentId))
          ? ({
              roundId: order.roundId,
              roundNumber: order.roundNumber,
              reason: order.reason,
            } satisfies IntentRunOrder)
          : undefined,
    };
  });

/**
 * Which of a goal's Open intents wait only for room under a cap (goal port D1, W1 review N2):
 * the ones Plan automatically would start (`dispatchableIntents`), while the goal runs with it
 * on and its own "Run at most" or the target's "Run at most (whole target)" is reached. An
 * intent counts from its claim until its chain lets it go, as the loop counts it.
 */
export const capacityWaits = (store: Store, targetId: string, goalId: string) =>
  Effect.gen(function* () {
    const waits = new Map<string, IntentCapacityWait>();
    const goal = yield* store.loadGoal(goalId);
    if (goal === undefined || goal.status !== "running") return waits;
    const { settings } = yield* store.goalSettings(goalId);
    if (!settings.planAutomatically) return waits;
    const claimed = yield* store.claimedIntents();
    const limit = yield* store.targetRunLimit(targetId);
    const goalBusy = claimed.filter((each) => each.goalId === goalId).length;
    const reason: IntentCapacityWait | undefined =
      goalBusy >= settings.maxConcurrent
        ? "goal_at_capacity"
        : claimed.length >= limit.maxConcurrent
          ? "target_at_capacity"
          : undefined;
    if (reason === undefined) return waits;
    for (const intent of yield* store.dispatchableIntents(goalId))
      waits.set(intent.intentId, reason);
    return waits;
  });

/**
 * What holds a parked worker's due wake back while its goal runs (F6c fix 1, L2), or
 * `undefined` when nothing does:
 *
 * - **no place**, counted as the goal loop counts it: the goal's "Run at most" or the
 *   target's is reached by the intents claimed now (a parked one takes none);
 * - else **it could not start**: the last `intent.wake.waiting` event since this worker
 *   was parked, with bit's sentence. A place that fills afterwards is the reason again,
 *   which is why the place is read first.
 *
 * A goal that does not run answers `undefined`: the page says that from the goal.
 */
const wakeHeldOf = (
  store: Store,
  intent: StoredIntent,
  parkedAt: number,
  events: readonly {
    readonly kind: string;
    readonly payload: unknown;
    readonly recordedAt: number;
  }[],
) =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(intent.goalId);
    if (goal === undefined || goal.status !== "running") return undefined;
    const { settings } = yield* store.goalSettings(intent.goalId);
    const claimed = yield* store.claimedIntents();
    const limit = yield* store.targetRunLimit(intent.targetId);
    if (
      claimed.filter((each) => each.goalId === intent.goalId).length >=
        settings.maxConcurrent ||
      claimed.length >= limit.maxConcurrent
    )
      return { reason: "no_place" as const };
    const waited = events
      .filter(
        (event) =>
          event.kind === WAKE_WAITING_KIND && event.recordedAt >= parkedAt,
      )
      .at(-1);
    if (waited === undefined) return undefined;
    const detail = text(field(waited.payload, "detail"));
    return {
      reason: "could_not_start" as const,
      ...(detail === null ? {} : { detail }),
    };
  });

/**
 * An attempt's compactions as its page and `read_attempt` say them (findings loop PC): how
 * many times its harness compacted its session, the two goal settings it was started under,
 * and when bit's request to hand off **reached its session** — the time of the compaction
 * whose request the session took, not of the count reaching the number (PC fix 1, n1).
 * Both settings are null for an attempt started before them.
 */
export const attemptCompactionView = (
  row: Pick<AttemptRow, "compaction_resend" | "compaction_handoff_after">,
  compactions: AttemptCompactions | undefined,
): NonNullable<IntentAttemptView["compaction"]> => {
  const after = row.compaction_handoff_after;
  return {
    count: compactions?.count ?? 0,
    resendState:
      row.compaction_resend === null ? null : row.compaction_resend === 1,
    handOffAfter: after,
    handOffAskedAt: handOffAskedAt(compactions, after) ?? null,
  };
};

/**
 * The views of a goal's intents, in order. One read of the goal's settings and rounds, then
 * the per-intent reads.
 */
export const intentViewsOf = (store: Store, intents: readonly StoredIntent[]) =>
  Effect.gen(function* () {
    if (intents.length === 0) return [] as IntentView[];
    const goalIds = [...new Set(intents.map((intent) => intent.goalId))];
    const defaults = new Map<
      string,
      Pick<GoalSettings, "defaultWorker" | "fallbackWorker">
    >();
    const roundNumbers = new Map<string, number>();
    const ended = new Set<string>();
    /** What waits on the operator under each goal, longest wait first (round intentgroups). */
    const needsYou = new Map<string, readonly StoredNeedsYou[]>();
    /*
     * Each goal's reports, and those whose review failed (findings loop F6b-2; F6b-1
     * review 1, n1): read once per goal, not once per intent.
     */
    const reports = new Map<string, readonly StoredReport[]>();
    const reviewFailed = new Map<string, readonly ReportReviewFailedView[]>();
    // What bit owed or owes on them (findings loop F6c): who was told each verdict.
    const wakes = new Map<string, readonly ReportWake[]>();
    for (const goalId of goalIds) {
      wakes.set(
        goalId,
        yield* Effect.orElseSucceed(store.reportWakesOfGoal(goalId), () => []),
      );
      const targetId =
        intents.find((intent) => intent.goalId === goalId)?.targetId ?? "";
      reports.set(
        goalId,
        yield* Effect.orElseSucceed(store.reportsOfGoal(goalId), () => []),
      );
      reviewFailed.set(
        goalId,
        yield* store.reviewFailedReports(targetId, goalId),
      );
    }
    for (const goalId of goalIds) {
      const loaded = yield* Effect.option(store.loadGoal(goalId));
      if (
        Option.isSome(loaded) &&
        loaded.value !== undefined &&
        loaded.value.status !== "running" &&
        loaded.value.status !== "paused"
      )
        ended.add(goalId);
      if (Option.isSome(loaded) && loaded.value !== undefined)
        needsYou.set(goalId, loaded.value.needsYou);
      const settings = yield* Effect.option(store.goalSettings(goalId));
      if (Option.isSome(settings))
        defaults.set(goalId, settings.value.settings);
      const rounds = yield* Effect.orElseSucceed(
        store.roundsForGoal(goalId),
        () => [],
      );
      [...rounds].reverse().forEach((round, index) => {
        roundNumbers.set(round.roundId, index + 1);
      });
    }
    // Which finding intents build on each exploration intent, per goal (findings loop F5).
    const usedBy = new Map<string, ReadonlyMap<string, readonly string[]>>();
    for (const goalId of goalIds)
      usedBy.set(
        goalId,
        yield* Effect.orElseSucceed(
          store.findingLinksForGoal(goalId),
          () => new Map<string, readonly string[]>(),
        ),
      );
    const views: IntentView[] = [];
    for (const intent of intents) {
      views.push(
        yield* intentViewOf(store, intent, {
          settings: defaults.get(intent.goalId),
          roundNumber: (roundId) => roundNumbers.get(roundId) ?? null,
          ended: ended.has(intent.goalId),
          usedBy: usedBy.get(intent.goalId)?.get(intent.intentId) ?? [],
          reports: (reports.get(intent.goalId) ?? []).filter(
            (report) => report.intentId === intent.intentId,
          ),
          reviewFailed: (reviewFailed.get(intent.goalId) ?? []).filter(
            (report) => report.intentId === intent.intentId,
          ),
          wakes: wakes.get(intent.goalId) ?? [],
          needsYou: (needsYou.get(intent.goalId) ?? []).filter(
            (each) => each.intentId === intent.intentId,
          ),
        }),
      );
    }
    return views;
  });

/** One intent's view, given its goal's default worker and round numbering. */
const intentViewOf = (
  store: Store,
  intent: StoredIntent,
  goal: {
    readonly settings:
      Pick<GoalSettings, "defaultWorker" | "fallbackWorker"> | undefined;
    readonly roundNumber: (roundId: string) => number | null;
    /** The goal has ended: nothing checks its intents again. */
    readonly ended?: boolean | undefined;
    /** The finding intents that build on this intent (findings loop F5). */
    readonly usedBy?: readonly string[] | undefined;
    /** Its reports, oldest first (findings loop F6b-2). */
    readonly reports?: readonly StoredReport[] | undefined;
    /** Its reports whose review failed: read with the goal's (F6b-1 review 1, n1). */
    readonly reviewFailed?: readonly ReportReviewFailedView[] | undefined;
    /** The verdicts bit owed or owes on its goal's reports (findings loop F6c). */
    readonly wakes?: readonly ReportWake[] | undefined;
    /** What of it waits on the operator, longest wait first (round intentgroups). */
    readonly needsYou: readonly StoredNeedsYou[];
  },
) =>
  Effect.gen(function* () {
    const attempts = yield* store.attemptsForIntent(intent.intentId);
    const observations = yield* store.observationsForIntent(intent.intentId);
    // What its kind carries (findings loop F5): the intents a finding intent builds on,
    // each with the observations it used.
    const linkedIntents: LinkedIntentView[] = [];
    for (const linkedId of intent.linkedIntentIds) {
      const linked = yield* store.intent(linkedId);
      if (linked === undefined) continue;
      linkedIntents.push({
        intentId: linked.intentId,
        question: linked.question,
        status: linked.status,
        observations: [...(yield* store.observationsForIntent(linkedId))]
          .sort((a, b) => a.sequence - b.sequence)
          .map((observation) => ({
            observationId: observation.observationId,
            outcome: observation.outcome,
            line: `${observation.resultLine ?? observation.testedClaim}${observation.workerRefused === true ? ` (${WORKER_REFUSED_MARK})` : ""}`,
          })),
      });
    }
    const steers = yield* store.attemptSteersForIntent(intent.intentId);
    const goalMessages = yield* store.attemptGoalMessagesForIntent(
      intent.intentId,
    );
    const criticalActions = yield* store.criticalActionsForIntent(
      intent.intentId,
    );
    const events = yield* store.intentEvents(intent.intentId);
    // Each attempt's compactions (findings loop PC): how many, and when.
    const compactions = yield* Effect.orElseSucceed(
      store.compactionsOfAttempts(attempts.map((row) => row.id)),
      () => new Map<string, { count: number; at: readonly number[] }>(),
    );
    // Its positives and what triage made of them (findings loop F4).
    const triages = yield* store.triagesForIntent(intent.intentId);
    // Each constraint's rule as it reads now, for an end `constraint_prohibited` (surface
    // tree ST3b-2): a deleted one has no row, and the end then shows "a deleted constraint".
    const constraintRules = yield* store.constraintRules(intent.targetId);
    const unchecked = triages.filter(holdsIntent);
    // Left unchecked in YOLO mode (round yolo1): they hold nothing, and can still be checked.
    const leftUnchecked = triages.filter(
      (triage) => triage.status === "pending" && triage.uncheckedAt !== null,
    );
    // Its reports whose review failed (findings loop F6b-1): the operator's to decide.
    const reportsWaiting = goal.reviewFailed ?? [];
    const ownReports = new Set(
      (goal.reports ?? []).map((report) => report.reportId),
    );
    const wakes = (goal.wakes ?? []).filter((wake) =>
      ownReports.has(wake.reportId),
    );
    const reports = intentReportViews(goal.reports ?? [], attempts, wakes);
    /*
     * Its worker is parked (findings loop F6c): the attempt that holds the claim has
     * settled with `parked_at` set. Which report it waits on, and with whom, is read as
     * the chain's own step reads it (`reportHoldingIntent`).
     */
    const holder =
      intent.status === "claimed"
        ? attempts.find((row) => row.id === intent.claimedByAttemptId)
        : undefined;
    const holding =
      holder !== undefined && isParkedNow(holder, intent)
        ? yield* Effect.orElseSucceed(
            store.reportHoldingIntent(intent.intentId),
            () => undefined,
          )
        : undefined;
    // What holds its wake back, once the verdict is in (F6c fix 1, L2).
    const wakeHeldBy =
      holder !== undefined &&
      holder.parked_at !== null &&
      holding?.decided === true
        ? yield* Effect.orElseSucceed(
            wakeHeldOf(store, intent, holder.parked_at, events),
            () => undefined,
          )
        : undefined;
    const parked: IntentParkedView | undefined =
      // `holding` is read only for a holder that is parked now; the null check narrows.
      holder === undefined || holder.parked_at === null || holding === undefined
        ? undefined
        : {
            attemptId: holder.id,
            reportId: holding.reportId,
            with: holding.withOperator ? "operator" : "reviewer",
            wakeDue: holding.decided,
            ...(wakeHeldBy === undefined ? {} : { wakeHeldBy }),
            since: holder.parked_at,
          };
    // The pause-held pick (bug-forge E, C4 review 2 N3): what Resume's dialog must know.
    const held =
      intent.status === "open"
        ? yield* store.pauseHeld(intent.intentId)
        : undefined;
    const planned =
      goal.settings === undefined
        ? [...intent.workers, ...intent.suggestedWorkers].map((worker) =>
            withIntentSuggestion(intent, worker),
          )
        : effectiveChain(
            intent,
            goal.settings.defaultWorker,
            goal.settings.fallbackWorker,
          );
    // A worker that ran reads as it was started, whatever the goal's default is now; on an
    // open intent every worker may still start, so each reads as it would.
    const chain =
      intent.status === "open"
        ? planned
        : planned.map((worker, index) => {
            const ran = attempts
              .filter(
                (row) =>
                  row.chain_index === index &&
                  row.chain_run === intent.chainRun,
              )
              .at(-1);
            return ran === undefined ? worker : workerAsStarted(worker, ran);
          });

    /** The definition an attempt ran as (slice 5b, fix 1, M1). */
    const ranAs = (row: (typeof attempts)[number]): string =>
      row.definition_id ?? definitionOfWorker(row.worker);
    /** " as worker-idor" when it ran as other than its chain worker's own definition. */
    const asWords = (row: (typeof attempts)[number]): string => {
      const inChain =
        row.chain_index === null ? undefined : planned[row.chain_index];
      const own =
        inChain === undefined ? undefined : workerAsStarted(inChain, row);
      const ran = ranAs(row);
      return own === undefined || own.definitionId === ran ? "" : ` as ${ran}`;
    };
    /** An attempt of this intent by id, with its number (bug-forge C4). */
    const numbered = (
      attemptId: string | null,
    ): { readonly attemptId: string; readonly number: number } | null => {
      if (attemptId === null) return null;
      const at = attempts.findIndex((other) => other.id === attemptId);
      return at < 0 ? null : { attemptId, number: at + 1 };
    };
    const attemptList: IntentAttemptView[] = attempts.map((row, index) => {
      const own = observations.filter(
        (observation) => observation.provenance.attemptId === row.id,
      );
      const claims = triages.filter((each) => each.attemptId === row.id);
      /*
       * A positive it claimed that no longer stands (F4 review 1, L4). Its worker's own
       * Positive verdict rests on nothing once triage took its positive away and none is
       * left — the rule the chain's end holds (`chainRunOutcomes`) — so the attempt is not
       * shown Positive; nor is one whose recorded positive was dismissed afterwards.
       */
      const outcomes = own.map(countedOutcome);
      const voided = positiveVerdictVoided({
        endVerdict: row.end_verdict,
        outcomes,
        dismissed: claims.some(
          (each) => each.status === "dismissed" || each.uncheckedAt !== null,
        ),
        resultDismissed: claims.some(isDismissedResult),
        // A fact check or a verification is Positive by its end's result alone (F1).
        kind: intent.kind,
        endResult: row.end_result,
      });
      const positiveDismissed =
        voided ||
        (!outcomes.includes("positive") &&
          claims.some(
            (each) =>
              each.status === "dismissed" && each.observationId !== null,
          ));
      const refused = isRefused(row.checked);
      const result = voided
        ? resultOf(settledByResultOnly(intent.kind) ? [] : own)
        : (attemptEndOf(row)?.verdict ??
          resultOf(settledByResultOnly(intent.kind) ? [] : own));
      return {
        // What was found of its run (round workerfb1); nothing for one that did not refuse.
        ...(row.checked === null || row.checked.answer === "not_refused"
          ? {}
          : { check: row.checked }),
        ...(positiveDismissed ? { positiveDismissed: true as const } : {}),
        ...(claims.length === 0 ? {} : { triage: claims.map(triageView) }),
        ...(claims.some((each) => each.status === "running")
          ? { triageRunning: true as const }
          : {}),
        // Its compactions and the two settings it was started under (findings loop PC).
        compaction: attemptCompactionView(row, compactions.get(row.id)),
        attemptId: row.id,
        number: index + 1,
        status: attemptRunStatus(row.status),
        chainIndex: row.chain_index,
        pill: attemptPill(row),
        definitionId: ranAs(row),
        harnessSessionId: row.harness_session_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        // Its worker's own verdict (bug-forge C3), when it gave one; else its observations'.
        // A Positive verdict with nothing left under it is not its result (F4 review 1, L4).
        // On a fact check or a verification only the end's result is one (F5 review 1, F1):
        // what the attempt recorded on the way is knowledge, shown as observations.
        // A refused worker's no is none (round workerfb1).
        result: refused && result !== "positive" ? null : result,
        observationCount: own.length,
        conditions: [...new Set(own.map(observationConditions))].join(" · "),
        handoff:
          row.handoff_state === null
            ? null
            : {
                state:
                  row.handoff_state === "pending" ||
                  row.handoff_state === "stored" ||
                  row.handoff_state === "missing" ||
                  row.handoff_state === "not_asked"
                    ? row.handoff_state
                    : "missing",
                summary: row.handoff_summary,
                reason: row.handoff_reason,
              },
        stop:
          row.stopped_at === null
            ? null
            : row.stopped_by === "planner"
              ? {
                  // "Stopped by planner · <reason>", and the full "Stop message to the
                  // worker" under the attempt (slice 6c, H4g): the operator's to read.
                  reason: row.stop_reason,
                  at: row.stopped_at,
                  by: "planner" as const,
                  message: row.stop_message,
                  roundId: row.stop_round_id,
                  roundNumber:
                    row.stop_round_id === null
                      ? null
                      : goal.roundNumber(row.stop_round_id),
                }
              : {
                  ...operatorStop(
                    row.stop_reason,
                    row.stopped_at,
                    criticalActions,
                  ),
                  by: "operator" as const,
                },
        windDown:
          row.wind_down_at === null
            ? row.force_stopped_at === null
              ? null
              : {
                  // Force-stopped without having been asked (a start, a handoff summary
                  // that outlasted the window): said with the goal's own reason.
                  why: "paused" as const,
                  at: row.force_stopped_at,
                  message: "",
                  forceStoppedAt: row.force_stopped_at,
                  uncertainCall: row.uncertain_call,
                  end: "force_stopped" as const,
                  refused: null,
                }
            : {
                why:
                  row.wind_down_why === "ended" ||
                  row.wind_down_why === "completed" ||
                  row.wind_down_why === "compactions"
                    ? row.wind_down_why
                    : ("paused" as const),
                at: row.wind_down_at,
                message: row.wind_down_message ?? "",
                forceStoppedAt: row.force_stopped_at,
                uncertainCall: row.uncertain_call,
                // How its run ended (bug-forge B fix 1): null while it still runs.
                end: row.status === "running" ? null : windDownEndOfRow(row),
                refused: row.wind_down_refused,
              },
        end: attemptEndOf(row, constraintRules) ?? null,
        failure: row.failure,
        resumedFrom: row.resumed_from,
        // One harness session across attempts (bug-forge C4).
        continuesAttempt: numbered(row.continues_attempt_id),
        resumedAs: numbered(
          attempts.find(
            (later) =>
              later.continues_attempt_id === row.id &&
              later.start_refusal === null,
          )?.id ?? null,
        ),
        reopenRefused: row.reopen_refused,
        // Parked now, was parked once, and what its first message told it (F6c).
        ...(parked?.attemptId === row.id ? { parked } : {}),
        parkedAt: row.parked_at,
        ...(wakes.some(
          (wake) =>
            wake.deliveredTo === row.id &&
            (wake.deliveredBy === "wake" || wake.deliveredBy === "fresh"),
        )
          ? {
              verdictsTold: wakes.flatMap((wake) =>
                wake.deliveredTo === row.id &&
                (wake.deliveredBy === "wake" || wake.deliveredBy === "fresh")
                  ? [
                      {
                        reportId: wake.reportId,
                        verdict: wake.verdict,
                        by: wake.deliveredBy,
                      },
                    ]
                  : [],
              ),
            }
          : {}),
        startedAutomatically: row.started_automatically === 1,
        folder: row.folder,
        startRefusal: row.start_refusal,
        steers: steers
          .filter((steer) => steer.attemptId === row.id)
          .map((steer) => ({
            messageId: steer.messageId,
            roundId: steer.roundId,
            roundNumber: goal.roundNumber(steer.roundId),
            message: steer.message,
            deliveredAt: steer.deliveredAt,
          })),
        goalMessages: goalMessages
          .filter((message) => message.attemptId === row.id)
          .map((message) => {
            const approval =
              message.actionId === null
                ? undefined
                : criticalActions.find(
                    (action) => action.actionId === message.actionId,
                  );
            return {
              messageId: message.messageId,
              goalSessionId: message.goalSessionId,
              sessionTitle: null,
              message: message.message,
              why: message.why,
              critical: message.critical,
              approvedActionId: message.actionId,
              approvedAt: approval?.settledAt ?? null,
              deliveredAt: message.deliveredAt,
            };
          }),
        // An approved message shows as its delivered message, with the approval — unless
        // its delivery was not confirmed (fix 4, F1): no message row says it was sent, so
        // the request stays here with its outcome.
        criticalRequests: criticalActions
          .filter(
            (action) =>
              action.attemptId === row.id &&
              !(
                action.kind === "message" &&
                action.state === "approved" &&
                !isUncertainOutcome(action.outcome)
              ),
          )
          .map((action) => ({
            actionId: action.actionId,
            kind: action.kind,
            goalSessionId: action.goalSessionId,
            sessionTitle: null,
            message: action.message,
            why: action.why,
            state: action.state,
            outcome: action.outcome,
            requestedAt: action.requestedAt,
            settledAt: action.settledAt,
          })),
      };
    });

    /*
     * A handoff the chain did not follow with a worker (fix 2 nit): the next thing after it
     * is the chain stopping, not an attempt starting. Its line then ends at the summary.
     */
    const stoppedAfter = (at: number): boolean => {
      // A row whose start failed is not a worker that continued (fix 2, M-1).
      const nextStart = attempts.find(
        (row) => row.started_at >= at && row.start_refusal === null,
      );
      const nextStop = events.find(
        (other) =>
          other.recordedAt >= at &&
          (other.kind === "intent.chain.paused" ||
            other.kind === "intent.chain.wound_down" ||
            other.kind === "intent.chain.none_ran"),
      );
      return (
        nextStop !== undefined &&
        (nextStart === undefined || nextStop.recordedAt <= nextStart.started_at)
      );
    };
    /** "attempt N", as the attempt list counts them (5a review 4, nit 3), or the id. */
    const resumedFromWords = (attemptId: string): string => {
      const at = attempts.findIndex((row) => row.id === attemptId);
      return at === -1 ? attemptId : `attempt ${String(at + 1)}`;
    };
    const history: IntentHistoryEntry[] = [
      ...events.flatMap((event) => {
        const line = historyLine(
          event,
          goal.roundNumber,
          event.kind === "intent.handoff" && stoppedAfter(event.recordedAt),
          (attemptId) => {
            const at = attempts.findIndex((row) => row.id === attemptId);
            const row = attempts[at];
            if (row === undefined) return null;
            return row.chain_index === null
              ? `the worker of attempt ${String(at + 1)}`
              : `Worker ${String(row.chain_index + 1)}`;
          },
          goal.ended === true,
          isSideQuest(intent),
          new Set(reportsWaiting.map((report) => report.reportId)),
        );
        return line === undefined ? [] : [line];
      }),
      ...attempts.map((row, index): IntentHistoryEntry => {
        const worker =
          row.chain_index === null
            ? "An attempt"
            : `Worker ${String(row.chain_index + 1)}`;
        return {
          at: row.started_at,
          who: attemptStartedBy(row),
          // A row whose start failed never ran (fix 2, M-1).
          text:
            row.start_refusal === null
              ? `${worker} started attempt ${String(index + 1)}${row.started_automatically === 1 ? " automatically" : ""}${row.resumed_from === null ? "" : `, resumed from ${resumedFromWords(row.resumed_from)}`}${asWords(row)}${
                  // bug-forge C4: whether it reopened that attempt's session, or could not.
                  row.continues_attempt_id !== null
                    ? `, in the same session as ${resumedFromWords(row.continues_attempt_id)}`
                    : row.reopen_refused !== null
                      ? `, in a fresh session: the ${attempts.find((other) => other.id === row.resumed_from)?.parked_at != null ? "parked" : "paused"} session could not be reopened ${inBrackets(row.reopen_refused)}`
                      : ""
                }${
                  // F6c: the verdict bit woke it with, or told it in a parked worker's place.
                  (() => {
                    const told = wakes.filter(
                      (wake) =>
                        wake.deliveredTo === row.id &&
                        (wake.deliveredBy === "wake" ||
                          wake.deliveredBy === "fresh"),
                    );
                    return told.length === 0
                      ? ""
                      : `; bit ${told[0]?.deliveredBy === "wake" ? "woke it with" : "told it"} the verdict on ${told.map((wake) => `${wake.reportId} (${wake.verdict})`).join(", ")}`;
                  })()
                }.`
              : `${worker} could not start: ${row.start_refusal}`,
        };
      }),
      // A planner round's stop (slice 6c): its reason, never the message, in the history.
      ...attempts.flatMap((row, index): IntentHistoryEntry[] => {
        if (row.stopped_by !== "planner" || row.stopped_at === null) return [];
        const round =
          row.stop_round_id === null
            ? null
            : goal.roundNumber(row.stop_round_id);
        return [
          {
            at: row.stopped_at,
            who: "planner",
            text: `The main agent of ${round === null ? "a planner round" : `round ${String(round)}`} stopped attempt ${String(index + 1)}${row.stop_reason === null ? "" : ` (“${row.stop_reason}”)`}; the chain moves on with its stop message.`,
          },
        ];
      }),
    ].sort((a, b) => a.at - b.at);

    // What became of the fallback worker's turn in the latest run (round workerfb1).
    const turn = events
      .filter(
        (event) =>
          (event.kind === FALLBACK_RUNS_KIND ||
            event.kind === FALLBACK_SKIPPED_KIND) &&
          field(event.payload, "chainRun") === intent.chainRun,
      )
      .at(-1);
    const fallbackTurn =
      turn === undefined
        ? undefined
        : {
            runs: turn.kind === FALLBACK_RUNS_KIND,
            why: text(field(turn.payload, "why")) ?? "",
          };

    const inconclusiveReason = intentInconclusiveReason(
      intent.status,
      attempts.map(attemptEndFacts),
    );
    // Where a non-exploration intent stands: the one derivation (`intentResult.ts`).
    const result = intentResultOf({
      kind: intent.kind,
      status: intent.status,
      attempts: attempts.map(attemptEndFacts),
      positives: observations
        .filter((observation) => countedOutcome(observation) === "positive")
        .map((observation) => ({
          observationId: observation.observationId,
          attemptId: observation.provenance.attemptId,
        })),
      triagePending: unchecked.length > 0,
    });
    // Each marker with what the newest attempt that reported marker results saw of it.
    const reported = [...attempts]
      .map((row, index) => ({
        number: index + 1,
        // None of a refused worker's (round workerfb1), but for a positive.
        endAt: attemptEndFacts(row).endAt,
        results: storedMarkerResults(row.end_marker_results),
      }))
      .filter((each) => each.results !== undefined && each.endAt !== null)
      .sort((a, b) => (a.endAt ?? 0) - (b.endAt ?? 0))
      .at(-1);
    const markers: IntentMarkerView[] = intent.markers.map((marker) => {
      const seen = reported?.results?.find((each) => each.marker === marker.id);
      return {
        ...marker,
        ...(seen === undefined || reported === undefined
          ? {}
          : {
              result: seen.result,
              ...(seen.note === undefined ||
              seen.note === null ||
              seen.note.trim() === ""
                ? {}
                : { note: seen.note }),
              attemptNumber: reported.number,
            }),
      };
    });
    return {
      // Its kind and what the kind carries (findings loop F5); nothing for exploration.
      ...(intent.kind === "exploration" ? {} : { kind: intent.kind }),
      ...(intent.statement === null ? {} : { statement: intent.statement }),
      ...(markers.length === 0 ? {} : { markers }),
      ...(linkedIntents.length === 0 ? {} : { linkedIntents }),
      ...(goal.usedBy === undefined || goal.usedBy.length === 0
        ? {}
        : { usedBy: goal.usedBy }),
      ...(result === undefined ? {} : { result }),
      intentId: intent.intentId,
      goalId: intent.goalId,
      question: intent.question,
      status: intent.status,
      anchoredTo: intent.anchoredTo,
      addressesDimension: intent.addressesDimension,
      // The nodes it is about, by path as the tree stands now (surface tree ST2).
      nodes: yield* store.intentNodePaths(intent.intentId),
      createdAt: intent.createdAt,
      claimedByAttemptId: intent.claimedByAttemptId,
      suggestion: {
        instanceId: intent.suggestion.instanceId,
        model: intent.suggestion.model,
        modelOptions: intent.suggestion.modelOptions,
      },
      attempts: intent.attemptCount,
      promotion: intent.promotion,
      // The main agent's own choices, as they run (a default worker follows the settings).
      workers: chain.slice(0, intent.workers.length),
      workerSkills: intent.workerSkills,
      closure: intent.closure,
      rejection: intent.rejection,
      chain,
      chainNext: intent.chainNext,
      ...(fallbackTurn === undefined ? {} : { fallbackTurn }),
      ...(intent.refusedWorkers.length === 0
        ? {}
        : { refusedWorkers: intent.refusedWorkers }),
      attemptList,
      history,
      completedAt: intent.completedAt,
      // The positives nobody has checked yet (findings loop F4), and whether they are what
      // holds it open: its chain's last word was the triage hold.
      ...(unchecked.length === 0
        ? {}
        : { triagePending: unchecked.map(triageView) }),
      ...(leftUnchecked.length === 0
        ? {}
        : { triageUnchecked: leftUnchecked.map(triageView) }),
      ...(reportsWaiting.length === 0 ? {} : { reportsWaiting }),
      ...(goal.needsYou.length === 0
        ? {}
        : {
            needsYou: goal.needsYou.map(({ kind, subjectId, since }) => ({
              kind,
              subjectId,
              since,
            })),
          }),
      ...(reports.length === 0 ? {} : { reports }),
      ...(parked === undefined ? {} : { parked }),
      ...(intent.status === "open" &&
      events.filter((event) => LEAVE_KINDS.includes(event.kind as never)).at(-1)
        ?.kind === TRIAGE_HOLD_KIND
        ? { heldByTriage: true as const }
        : {}),
      // Why it is inconclusive (findings loop F1): its worker's own reason, when it gave one.
      ...(inconclusiveReason === undefined ? {} : { inconclusiveReason }),
      statusChangedAt: statusChangedAt(intent, events, attempts),
      ...(held?.pick === undefined
        ? {}
        : {
            pauseHeld: {
              resumeFrom: held.resumeFrom,
              workerIndex: held.workerIndex,
              pickInstanceId: held.pick.instanceId,
            },
          }),
    } satisfies IntentView;
  });

/** Whether an approved action's outcome is one bit could not confirm (fix 3, fix 4). */
export const isUncertainOutcome = (outcome: string | null): boolean =>
  outcome?.startsWith("uncertain") === true;

/**
 * A stop as the operator reads it (slice 6a fix 3 M2, fix 4 L5). A stop the goal agent asked
 * for is recorded with bit's facts only — what agents read back — and the operator's view
 * says it was at the goal agent's request, with the agent's reason from the action's row on
 * its own line: theirs to see, never an agent's. The action id is for agents only.
 */
const operatorStop = (
  stopReason: string | null,
  at: number,
  actions: readonly { readonly actionId: string; readonly why: string }[],
) => {
  const actionId = goalAgentStopAction(stopReason);
  if (actionId === undefined) return { reason: stopReason, at };
  return {
    reason: null,
    at,
    atGoalAgentRequest: true,
    goalAgentReason:
      actions.find((action) => action.actionId === actionId)?.why ?? null,
  };
};

/** A stop's reason in a history line (fix 4, L5): the action id is for agents only. */
const stopReasonWords = (stopReason: string | null): string =>
  stopReason === null
    ? ""
    : goalAgentStopAction(stopReason) !== undefined
      ? " at the goal agent's request"
      : ` (“${stopReason}”)`;
