/**
 * A finding intent's report in words (findings loop F6b-2, A9b K3–K3c, A14 P2): where it
 * stands on the intent's row, what each attempt's report records say, and how a review that
 * failed reads on its card. Pure: what the server sent, in the page's words. Nothing here
 * decides a state.
 */
import {
  MAX_REPORT_DISMISSALS,
  MAX_REPORT_RETURNS,
  MAX_REPORT_STAGE_FAILURES,
  type IntentReportView,
  type ReportReviewFailedView,
} from "@bit/contracts";

/** "1 of 3": which return or dismissal of its worker session a report was. */
const ofThree = (count: number | null, max: number): string =>
  count === null ? "" : `${String(count)} of ${String(max)}`;

/**
 * What follows "Returned" for a reviewer's return, on a check session's row and on the
 * opened session alike (F6b-2 review 1, L3): which return of the worker's session it was —
 * and, for the last one, that the report was stored anyway and waits for the operator.
 */
export const returnedCheckWords = (check: {
  readonly count: number | null;
  readonly reportState: IntentReportView["state"];
  readonly findingId: string | null;
}): string =>
  `${check.count === null ? "" : ` · return ${String(check.count)} of ${String(MAX_REPORT_RETURNS)}`}${
    check.reportState === "accepted" && check.findingId !== null
      ? ` · stored as ${check.findingId} anyway, needs your attention`
      : ""
  }`;

/** Who looks at a stage, by name. */
const checkerOf = (stage: "triage" | "review"): string =>
  stage === "triage" ? "triager" : "reviewer";

/** "reviewed" / "triaged". */
const checkedWord = (stage: "triage" | "review"): string =>
  stage === "triage" ? "triaged" : "reviewed";

/**
 * Where an intent's newest report stands, as its row's quiet second line (A9b K3, K3b, K3c):
 * `report received`, `report being triaged`, `report under review`, `report returned (1 of
 * 3) · worker fixing`, `report dismissed (2 of 3)`, `accepted → F-6`. Undefined with no
 * report, and for one whose review failed: that is the row's warning, said by
 * {@link reviewFailedRowWords}.
 */
export const reportRowWords = (
  reports: readonly IntentReportView[] | undefined,
  /** Whether the newest report's worker is still running: it is the one fixing it. */
  workerRunning: boolean,
): string | undefined => {
  const newest = reports?.at(-1);
  if (newest === undefined) return undefined;
  const fixing = workerRunning ? " · worker fixing" : "";
  switch (newest.state) {
    case "received":
      return "report received";
    case "triaging":
      return "report being triaged";
    case "reviewing":
      return "report under review";
    case "returned":
      // An operator's Return is none of the reviewer's three: it has no number.
      return `report returned${
        newest.decidedBy === "operator"
          ? " by you"
          : newest.count === null
            ? ""
            : ` (${ofThree(newest.count, MAX_REPORT_RETURNS)})`
      }${fixing}`;
    case "dismissed":
      return `report dismissed (${ofThree(newest.count, MAX_REPORT_DISMISSALS)})${fixing}`;
    case "accepted":
      return `accepted → ${newest.findingId ?? "a finding"}`;
    case "review_failed":
      // Nothing waits for you on it (round yolo1), so no chip says it: this does.
      return newest.uncheckedAt === undefined
        ? undefined
        : "report left unchecked";
  }
};

/**
 * How many runs of the failed stage ended without a verdict, in all (F6b-2 review 1, n11):
 * {@link MAX_REPORT_STAGE_FAILURES} the first time, and as many again for each Re-run that
 * failed the same way. Never fewer than the limit that failed it.
 */
const noVerdictRuns = (view: ReportReviewFailedView): number =>
  Math.max(view.failedRuns.length, MAX_REPORT_STAGE_FAILURES);

/**
 * How a failed review reads on its intent's row, after *Review failed* (A9b K3c):
 * `reviewer gave no verdict 3 times`, `triager could not be started`, `triager could not
 * check`. Said by how it failed (F6b-1 review 1, n2), never "crashed" for a stage that
 * never ran.
 */
export const reviewFailedRowWords = (view: ReportReviewFailedView): string => {
  const who = checkerOf(view.stage);
  switch (view.failureKind) {
    case "no_verdict":
      return `${who} gave no verdict ${String(noVerdictRuns(view))} times`;
    case "could_not_run":
      return `${who} could not be started`;
    case "couldnt_check":
      return `${who} could not check`;
  }
};

/** The card's head: "Review failed · the report could not be reviewed". */
export const reviewFailedHead = (view: ReportReviewFailedView): string =>
  `the report could not be ${checkedWord(view.stage)}`;

/**
 * The card's first line, its cause (A9b K3c; F6b-1 review 1, n2): which stage, how it
 * failed, and what the operator can do. The stored failure sentence follows it.
 */
export const reviewFailedCause = (view: ReportReviewFailedView): string => {
  const checked = checkedWord(view.stage);
  const again = view.stage === "triage" ? "triage" : "review";
  switch (view.failureKind) {
    case "no_verdict": {
      const runs = noVerdictRuns(view);
      // After a Re-run that failed again: the true total, and the round the stored
      // sentence under it speaks of.
      const times =
        runs > MAX_REPORT_STAGE_FAILURES
          ? `${String(runs)} times in all, ${String(MAX_REPORT_STAGE_FAILURES)} of them since your last Re-run`
          : `${String(runs)} times`;
      return `Could not be ${checked}: the report ${checkerOf(view.stage)} ended without a verdict ${times}. Re-run the ${again}, or decide yourself.`;
    }
    case "could_not_run":
      return `Could not be ${checked}: the ${checkerOf(view.stage)} could not be started, so nothing checked it. Fix what the line below names and Re-run the ${again}, or decide yourself.`;
    case "couldnt_check":
      return `Could not be ${checked}: the triager could not check the requests the report cites. Re-run the triage, or decide yourself.`;
  }
};

/** The label of a report record under its attempt, in the page's words. */
export const reportRecordHead = (report: IntentReportView): string => {
  switch (report.state) {
    case "received":
    case "triaging":
      return "Report submitted · being triaged";
    case "reviewing":
      return "Report submitted · under review";
    case "returned":
      return report.decidedBy === "operator"
        ? "Report returned by you"
        : "Report returned by the reviewer";
    case "dismissed":
      return report.decidedBy === "operator"
        ? "Report dismissed by you"
        : "Report dismissed by the triager";
    case "accepted":
      return `Report accepted → ${report.findingId ?? "a finding"}`;
    case "review_failed":
      return report.uncheckedAt !== undefined
        ? "Report left unchecked"
        : report.stage === "triage"
          ? "Triage failed"
          : "Review failed";
  }
};

/** "1 of 3 returns", "2 of 3", or "" — the count after a record's head. */
export const reportRecordCount = (report: IntentReportView): string => {
  if (report.state === "returned" && report.decidedBy !== "operator")
    return `${ofThree(report.count, MAX_REPORT_RETURNS)} returns`;
  if (report.state === "dismissed" && report.decidedBy !== "operator")
    return ofThree(report.count, MAX_REPORT_DISMISSALS);
  return "";
};

/**
 * Who accepted a report (A14 P2; F6b-2's *Accepted without review*): the reviewer; the
 * reviewer after the third return, flagged for the operator; or the operator, without a
 * review. Said wherever an accepted report is shown.
 */
export const acceptedByWords = (report: {
  readonly decidedBy: "triager" | "reviewer" | "operator" | null;
  readonly needsOperator: boolean;
}): string =>
  report.decidedBy === "operator"
    ? "Accepted by you without review"
    : report.needsOperator
      ? `Accepted by the reviewer after ${String(MAX_REPORT_RETURNS)} returns · needs your attention`
      : "Accepted by the reviewer";

/**
 * A report sent back while its worker was not running: who has been told (findings loop
 * F6c). The verdict reaches a worker three ways — it read it itself (`await`), bit woke its
 * parked session with it (`wake`), or a fresh worker was told in its place (`fresh`) — and
 * until one has happened it is **owed**: the parked worker is woken with it, or the next
 * worker started on the intent gets it with its first message.
 */
const toldWords = (
  report: IntentReportView,
  worker: string,
  how: "returned" | "dismissed",
  parked: boolean,
): string => {
  const told = report.toldAttempt ?? null;
  // Sent back before bit recorded who was told (pre-F6c): bit tells no later worker
  // (Follow-ups L, fuk R1-n3).
  if (told === null && report.verdictOwed !== true)
    return `bit has no record of a worker being told it was ${how}: it was sent back before bit kept one, and bit does not tell a later worker.`;
  if (report.verdictOwed === true || told === null)
    return parked
      ? "The intent's parked worker has not been told yet: bit wakes its session with the verdict."
      : `No worker has been told it was ${how} yet. The next worker you start on the intent — Run, Resume or Reopen — is told with its first message.`;
  const attempt = `attempt ${String(told.number)}`;
  switch (told.by) {
    case "await":
      return `${worker} read the verdict itself (${attempt}).`;
    case "wake":
      return `bit woke ${worker}'s session with the verdict, as ${attempt}.`;
    case "fresh":
      return `${worker}'s session was not there to be told; the worker of ${attempt} was told it was ${how} with its first message.`;
  }
};

/** The quiet line under a record: what is happening, and who is waiting on what. */
export const reportRecordNote = (
  report: IntentReportView,
  worker: string,
  workerRunning: boolean,
  /** The report its worker submitted after this one, if any: this one is history. */
  next?: string,
  /**
   * The intent's worker is parked on this report (findings loop F6c): its turn ended, and
   * bit wakes its session with the verdict. Usually the worker that submitted it; after a
   * Stop, the one started since.
   */
  parked = false,
): string | undefined => {
  const waiting = parked
    ? "The intent's worker is parked until the verdict"
    : `${worker} is waiting`;
  if (
    next !== undefined &&
    (report.state === "returned" || report.state === "dismissed")
  )
    return `${worker} submitted it again as ${next}.`;
  switch (report.state) {
    case "received":
    case "triaging":
      return `The triager is checking the requests it cites against its marker results. ${waiting}; nothing is asked of anyone.`;
    case "reviewing":
      return `Triage was valid. The reviewer is checking each claim in the report against the proofs. ${waiting}; nothing is asked of anyone.`;
    case "returned":
      return workerRunning
        ? `${worker} is fixing the report. Nothing waits on you: after ${String(MAX_REPORT_RETURNS)} returns without agreement the reviewer leaves it to you on the finding page.`
        : toldWords(report, worker, "returned", parked);
    case "dismissed":
      return workerRunning
        ? `${worker} is fixing its evidence.`
        : toldWords(report, worker, "dismissed", parked);
    case "accepted":
      return acceptedByWords(report);
    case "review_failed":
      return undefined;
  }
};

/**
 * The failed runs of a review that failed, in one sentence (A9b K3c: "one box with their
 * times"), given each time as the page formats it.
 */
export const failedRunsLine = (
  view: ReportReviewFailedView,
  time: (at: number) => string,
  worker: string,
): string => {
  const who = view.stage === "triage" ? "triager's" : "reviewer's";
  const all = view.failedRuns.map((run) => time(run.endedAt));
  // The last round's times; earlier rounds are counted, not listed (review 1, n11).
  const times = all.slice(-MAX_REPORT_STAGE_FAILURES);
  const list =
    times.length <= 1
      ? (times[0] ?? "")
      : `${times.slice(0, -1).join(", ")} and ${times.at(-1) ?? ""}`;
  const runs =
    view.failureKind === "couldnt_check"
      ? `The triager could not check the cited requests at ${time(view.failedAt)}.`
      : times.length === 0
        ? `The ${checkerOf(view.stage)} was never started.`
        : all.length > times.length
          ? `The ${who} session ended without a verdict ${String(all.length)} times, the last ${String(times.length)} at ${list}.`
          : `The ${who} session ended without a verdict at ${list}.`;
  return `${runs} The report is as ${worker} submitted it at ${time(view.submittedAt)}; ${view.stage === "review" ? "no claim was checked" : "no cited request was checked"}.`;
};
