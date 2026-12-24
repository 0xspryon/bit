/**
 * The words of the Findings list and a Finding page (A13, A14, findings loop F6a), apart from
 * the markup so they read the same on both and can be tested without a DOM.
 *
 * A report behind its finding reads as **behind**, never "invalid": the finding moved on since
 * the report was written, and nothing about the report is wrong. Verification is not shown:
 * it arrives with v2.
 */
import {
  MAX_REPORT_RETURNS,
  findingContestedWords,
  type FindingAttemptView,
  type FindingContestedView,
  type FindingMarkerView,
  type FindingReportState,
  type FindingRevisionView,
  type FindingSummary,
} from "@bit/contracts";

import { anchorShort, verdictLabel, type AttemptChipKind } from "./goalFormat";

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

/** The report's state in a Finding page's header (A14): one line, with a quieter tail. */
export interface PageReport {
  readonly tone: ReportCell["tone"];
  readonly label: string;
  /** Right after the label, muted. */
  readonly tail: string;
  /** Its own smaller line. */
  readonly sub: string;
}

/**
 * The header's report cell. On an old revision opened read-only it says where the report
 * stands **to that revision**, not to the finding's current one, which is not on the page.
 */
export const pageReport = (
  finding: Pick<FindingSummary, "report" | "revision" | "withdrawnAt">,
  shownRevision: number,
  acceptedBy?: "reviewer" | "operator",
): PageReport => {
  const { report, revision } = finding;
  const cell = reportCell(report, revision, finding.withdrawnAt !== null);
  const source = String(report.sourceRevision ?? 0);
  if (cell.tone === "attention")
    return {
      tone: cell.tone,
      label: cell.label,
      tail: "",
      sub: `${
        acceptedBy === "reviewer"
          ? `The reviewer returned it ${String(MAX_REPORT_RETURNS)} times without agreement`
          : "Flagged by the reviewer"
      }${
        report.state === "stale"
          ? ` · written from revision ${source}, finding is at ${String(revision)}`
          : ""
      }`,
    };
  if (report.state !== "none" && shownRevision !== revision)
    return {
      tone: "current",
      label:
        report.sourceRevision === shownRevision
          ? "Written from this revision"
          : `Written from revision ${source}`,
      tail: "",
      sub: "",
    };
  return {
    tone: cell.tone,
    label: cell.label,
    tail:
      cell.tone === "current"
        ? `, written from revision ${source}`
        : cell.tone === "behind"
          ? ` (written from revision ${source}, finding is at ${String(revision)})`
          : "",
    sub: "",
  };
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

/** A revision's fields that the page shows as text. */
export type RevisionField = "claim" | "impact" | "limitations";

/**
 * Where a field's text at the revision on show came from: the last revision up to it that
 * wrote the field, or `undefined` when it is as bit first stored it.
 */
export const fieldWrittenIn = (
  history: readonly FindingRevisionView[],
  shownRevision: number,
  field: RevisionField,
):
  { readonly by: FindingRevisionView; readonly added: boolean } | undefined => {
  const upTo = history
    .filter((each) => each.revision <= shownRevision)
    .sort((a, b) => b.revision - a.revision);
  for (const [index, each] of upTo.entries()) {
    const before = upTo[index + 1];
    if (before === undefined) return undefined;
    if (each[field] !== before[field])
      return { by: each, added: before[field] === null };
  }
  return undefined;
};

/** One line of what changed between two revisions (A14 P3). */
export interface RevisionChange {
  readonly mark: "+" | "~" | "−";
  readonly label: string;
  readonly text: string;
}

const FIELD_LABELS = {
  claim: "Claim",
  impact: "Impact",
  limitations: "Limitations",
} as const;
/** How many ids a changed line names before it counts the rest. */
const CHANGED_IDS = 8;

/**
 * What the finding says now that it did not say at the revision its report was written from
 * (A14 P3), and which of its parts are as the report has them. Compared end to end: a text
 * changed and changed back is no change.
 */
export const changedSince = (
  from: FindingRevisionView,
  to: FindingRevisionView,
): {
  readonly changes: readonly RevisionChange[];
  readonly unchanged: readonly string[];
} => {
  const changes: RevisionChange[] = [];
  const unchanged: string[] = [];
  for (const field of ["claim", "impact", "limitations"] as const) {
    const was = from[field];
    const now = to[field];
    if (was === now) unchanged.push(field);
    else
      changes.push({
        mark: was === null ? "+" : now === null ? "−" : "~",
        label: FIELD_LABELS[field],
        text: now ?? was ?? "",
      });
  }
  const ids = (
    label: string,
    was: readonly string[],
    now: readonly string[],
    short: (id: string) => string,
  ) => {
    const line = (mark: "+" | "−", moved: readonly string[]) => {
      if (moved.length === 0) return;
      const rest = moved.length - CHANGED_IDS;
      changes.push({
        mark,
        label,
        text: `${moved.slice(0, CHANGED_IDS).map(short).join(" · ")}${rest > 0 ? ` and ${String(rest)} more` : ""}`,
      });
    };
    const added = now.filter((id) => !was.includes(id));
    const removed = was.filter((id) => !now.includes(id));
    if (added.length + removed.length === 0)
      unchanged.push(label.toLowerCase());
    line("+", added);
    line("−", removed);
  };
  ids("Observations", from.observationIds, to.observationIds, anchorShort);
  ids("Requests", from.evidenceIds, to.evidenceIds, (id) => id);
  return { changes, unchanged };
};

/** "a, b and c". */
export const listed = (words: readonly string[]): string =>
  words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1) ?? ""}`;

/** How many history lines show before the older ones fold (A14 P6). */
export const HISTORY_SHOWN = 12;

/**
 * The history's lines (newest first) and how many of them the fold hides. A revision that is
 * open is never hidden: the operator got there from its line.
 */
export const historyFold = (
  history: readonly FindingRevisionView[],
  shownRevision: number,
  whole: boolean,
): {
  readonly lines: readonly FindingRevisionView[];
  readonly folded: number;
} => {
  const lines =
    whole ||
    history.length <= HISTORY_SHOWN ||
    history.slice(HISTORY_SHOWN).some((each) => each.revision === shownRevision)
      ? history
      : history.slice(0, HISTORY_SHOWN);
  return { lines, folded: history.length - lines.length };
};

/** The first revision that names an observation: where the planner brought it in. */
export const namedFrom = (
  history: readonly FindingRevisionView[],
  observationId: string,
): number | undefined =>
  history
    .filter((each) => each.observationIds.includes(observationId))
    .map((each) => each.revision)
    .sort((a, b) => a - b)[0];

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

/**
 * Whether a marker came out the way the claim needs: a present marker or a negative control
 * seen as declared, an **absent** one not seen — an absent marker declares what is seen when
 * the claim is false. This is what the page ticks.
 */
export const markerHeld = (
  marker: Pick<FindingMarkerView, "kind" | "result">,
): boolean =>
  marker.result === (marker.kind === "absent" ? "not_observed" : "observed");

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

/** An attempt's chip on the page: its worker's verdict, else how it stands. */
export const attemptOutcome = (
  attempt: Pick<FindingAttemptView, "status" | "verdict">,
): { readonly label: string; readonly kind: AttemptChipKind } => {
  const { verdict, status } = attempt;
  if (
    verdict === "positive" ||
    verdict === "negative" ||
    verdict === "inconclusive"
  )
    return { label: verdictLabel(verdict), kind: verdict };
  const words = status.replace(/_/gu, " ");
  return {
    label: `${words.charAt(0).toUpperCase()}${words.slice(1)}`,
    kind:
      status === "running"
        ? "running"
        : status === "failed"
          ? "failed"
          : status === "interrupted"
            ? "stopped"
            : status === "uncertain"
              ? "unknown"
              : "none",
  };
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
export interface ProofsNote {
  readonly lead: string;
  /** After the folder's path. */
  readonly rest: string;
}
export const proofsStateNote = (
  state: "copied" | "missing" | "not_copied",
): ProofsNote | undefined =>
  state === "missing"
    ? {
        lead: "The proofs folder is not on disk.",
        rest: "was moved or deleted. The rows stay; the raw requests and responses show again once the folder is back at that path.",
      }
    : state === "not_copied"
      ? {
          lead: "Not copied: the report was accepted, and its proofs are not in",
          // F6b-2 review 1, n9: no promise that the next start copies them — a copy that
          // keeps failing would make it a false one.
          rest: "yet. bit tries the copy again each time it starts. If this note is still here after a restart, the copy is failing, and the server's log says why.",
        }
      : undefined;

/** Where a proof file is under its target's folder: `findings/F-6/proofs/req-5012.http`. */
export const proofPath = (folder: string, name: string): string =>
  [...folder.split("/").filter(Boolean).slice(-3), name].join("/");

/** The `id` of a proof's row: what a citation goes to. */
export const proofRowId = (name: string): string => `proof-${name}`;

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

/** One piece of a finding's text: plain, code, or a request id that has a proof row. */
export interface TextPiece extends CitedPiece {
  /** The text itself marked it as code, with backticks; they are not part of it. */
  readonly code?: boolean;
}

/**
 * A finding's text as the page sets it (A14 P1): code only where the text itself marks it
 * with a pair of backticks on one line — nothing is guessed to be code — and a cited request
 * that has a proof as a link to it.
 */
export const textPieces = (
  text: string,
  requestIds: readonly string[],
): readonly TextPiece[] => {
  const pieces: TextPiece[] = [];
  let from = 0;
  const plain = (until: number) => {
    if (until > from)
      pieces.push(...citedPieces(text.slice(from, until), requestIds));
  };
  for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
    plain(match.index);
    for (const piece of citedPieces(match[1] ?? "", requestIds))
      pieces.push({ ...piece, code: true });
    from = match.index + match[0].length;
  }
  plain(text.length);
  return pieces;
};

/** A text without its code marks: where it is a title, not prose. */
export const withoutMarks = (text: string): string =>
  textPieces(text, [])
    .map((piece) => piece.text)
    .join("");
