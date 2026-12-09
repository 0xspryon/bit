/**
 * The words of the Findings list and a Finding page (A13, A14, findings loop F6a), apart from
 * the markup so they read the same on both and can be tested without a DOM.
 *
 * A report behind its finding reads as **behind**, never "invalid": the finding moved on since
 * the report was written, and nothing about the report is wrong. Verification is not shown
 * (it arrives with v2), nor proofs or the report pipeline (F6b).
 */
import {
  findingContestedWords,
  type FindingContestedView,
  type FindingReportState,
  type FindingRevisionView,
  type FindingSummary,
} from "@bit/contracts";

/** How a report cell reads: its tone, its line, and the smaller line under it. */
export interface ReportCell {
  readonly tone: "attention" | "behind" | "current" | "none";
  readonly label: string;
  readonly sub: string;
}

/** The report's state as the list's cell and the page's header say it. */
export const reportCell = (
  report: FindingReportState,
  revision: number,
  withdrawn: boolean,
): ReportCell => {
  const behind =
    report.state === "stale"
      ? `Written from revision ${String(report.sourceRevision ?? 0)}, finding is at ${String(revision)}`
      : "";
  // A withdrawn finding needs nobody: its flag is not the operator's to answer any more.
  if (report.needsOperator && !withdrawn)
    return {
      tone: "attention",
      label: "Needs your attention",
      sub:
        report.state === "stale"
          ? `Flagged by the reviewer · behind: ${behind.toLowerCase()}`
          : "Flagged by the reviewer",
    };
  switch (report.state) {
    case "none":
      return { tone: "none", label: "No report yet", sub: "" };
    case "current":
      return {
        tone: "current",
        label: "Current",
        sub: `Written from revision ${String(report.sourceRevision ?? revision)}`,
      };
    case "stale":
      return {
        tone: "behind",
        label: "Report is behind the finding",
        sub: behind,
      };
  }
};

/** What the list shows for a search and the Show withdrawn switch. */
export const findingsShown = (
  findings: readonly FindingSummary[],
  options: { readonly query: string; readonly showWithdrawn: boolean },
): readonly FindingSummary[] => {
  const words = options.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  return findings.filter((finding) => {
    if (!options.showWithdrawn && finding.withdrawnAt !== null) return false;
    if (words.length === 0) return true;
    const text = [
      finding.findingId,
      finding.claim,
      finding.sourceGoal.title,
      finding.sourceIntent.question,
      finding.withdrawReason ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
};

/** Who wrote a revision, in the history's words. */
export const revisionAuthor = (revision: FindingRevisionView): string =>
  revision.author === "bit"
    ? "bit · its finding intent was confirmed"
    : `Planner · round ${revision.roundId ?? "?"}`;

/** What a revision changed against the one before it, field by field. */
export const revisionChanges = (
  revision: FindingRevisionView,
  before: FindingRevisionView | undefined,
): readonly string[] => {
  if (before === undefined) return [];
  const changes: string[] = [];
  if (revision.claim !== before.claim) changes.push("claim");
  if (revision.impact !== before.impact) changes.push("impact");
  if (revision.limitations !== before.limitations) changes.push("limitations");
  if (revision.observationIds.join("\n") !== before.observationIds.join("\n"))
    changes.push("observations");
  if (revision.evidenceIds.join("\n") !== before.evidenceIds.join("\n"))
    changes.push("requests");
  return changes;
};

/** A marker's kind as the page labels it. */
export const MARKER_LABELS = {
  present: "Present",
  absent: "Absent",
  negative_control: "Negative control",
} as const;

/** A marker's result as the confirming worker reported it. */
export const markerResultWords = (
  result: "observed" | "not_observed" | "not_checked" | null,
): string =>
  result === null
    ? "No result reported"
    : result === "observed"
      ? "Observed"
      : result === "not_observed"
        ? "Not observed"
        : "Not checked";

/**
 * A marker's result with the worker's note: "Observed: <note>". Workers often begin the
 * note with the same word ("Observed: GET …"), so a note that already opens with the
 * result's words is shown as written rather than as "Observed: Observed: GET …".
 */
export const markerResultLine = (
  result: "observed" | "not_observed" | "not_checked" | null,
  note: string | null,
): string => {
  const words = markerResultWords(result);
  if (note === null) return words;
  const trimmed = note.trim();
  return trimmed.toLowerCase().startsWith(words.toLowerCase())
    ? trimmed
    : `${words}: ${trimmed}`;
};

/**
 * F5's contested mark on a page line (F6a review 1, L3): the words agents read, opening
 * with a capital — "Contested by its attempt's result check: the triager dismissed …".
 */
export const contestedLine = (contested: FindingContestedView): string => {
  const words = findingContestedWords(contested);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};
