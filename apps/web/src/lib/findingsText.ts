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

/* ── Proofs (findings loop F6b-2, A14 P1/P7) ─────────────────────────────── */

/** A file's size, as a proof row says it: `482 B`, `12.4 KB`, `1.2 MB`. */
export const proofSize = (bytes: number): string =>
  bytes < 1024
    ? `${String(bytes)} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** What the Proofs block says above its rows, for a folder that is not as it should be. */
export const proofsStateNote = (proofs: {
  readonly folder: string;
  readonly state: "copied" | "missing" | "not_copied";
}): string | undefined =>
  proofs.state === "missing"
    ? `The proofs folder is not on disk. ${proofs.folder} was moved or deleted. The rows stay; the raw requests and responses show again once the folder is back at that path.`
    : proofs.state === "not_copied"
      ? // F6b-2 review 1, n9: no promise that the next start copies them — a copy that
        // keeps failing would make it a false one.
        `Not copied: the report was accepted, and its proofs are not in ${proofs.folder} yet. bit tries the copy again each time it starts. If this note is still here after a restart, the copy is failing, and the server's log says why.`
      : undefined;

/** One piece of a report's text: plain, or a request id that has a proof row. */
export interface CitedPiece {
  readonly text: string;
  /** The request id, when this piece is one with a proof. */
  readonly requestId?: string;
}

/**
 * A report's text cut at each cited request that has a proof row (A14 P1: "hovering a cited
 * request id in it highlights its proof row, and clicking opens it"). Whole tokens only:
 * `req-5012` inside `req-50120` is not it. Longest ids first, so `req-501` never takes the
 * front of `req-5012`.
 */
export const citedPieces = (
  text: string,
  requestIds: readonly string[],
): readonly CitedPiece[] => {
  const ids = [...new Set(requestIds.filter((id) => id !== ""))].sort(
    (a, b) => b.length - a.length,
  );
  if (ids.length === 0) return [{ text }];
  const escaped = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])(${escaped.join("|")})(?![A-Za-z0-9_-])`,
    "gu",
  );
  const pieces: CitedPiece[] = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index;
    if (at > from) pieces.push({ text: text.slice(from, at) });
    pieces.push({ text: match[0], requestId: match[0] });
    from = at + match[0].length;
  }
  if (from < text.length) pieces.push({ text: text.slice(from) });
  return pieces;
};
