/**
 * A target's findings (findings loop F6a; DECISIONS §16, "minimal implementation: versioned
 * finding, cached report"), as the browser, the agents' tools and the briefs read them.
 *
 * A **finding** is a confirmed claim about the target. It belongs to the target, not to one
 * goal: every goal's planner sees every finding, withdrawn ones too. It remembers the goal and
 * the finding intent it came from.
 *
 * ## Revisions, and what does not make one
 *
 * A finding is versioned. Its revision moves **only** when report-relevant content changes —
 * claim, impact, limitations, the observations and the evidence it rests on — so a report
 * written from one revision is **stale** exactly when the finding has moved past it
 * ({@link findingReportState}). Withdrawal is not a revision: it is stored on the finding
 * and shown as its own history line, and it never makes a report stale. There is no
 * un-withdraw.
 *
 * ## Stale is not invalid
 *
 * A stale report is *behind* the finding, not wrong (DECISIONS §16, "a stale report is not
 * automatically false"). Every word here says behind, never invalid, and a stale report is
 * not counted as needing the operator while nothing can regenerate it (plan, round 3).
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { GoalStatus } from "./goal";
import { HttpExchangeView } from "./httpCapture";
import { CitedIdentity } from "./reports";
import { CONTESTED_MARK, TriageDecider } from "./triage";

/** Who wrote a revision: bit itself for revision 1, the planner's main agent for an update. */
export const FindingAuthor = Schema.Literals(["bit", "planner"]);
export type FindingAuthor = typeof FindingAuthor.Type;

/** One revision of a finding: what it said, and who changed it and why. */
export const FindingRevisionView = Schema.Struct({
  revision: Schema.Int,
  claim: Schema.String,
  /** Null: not written yet. Revision 1 carries none until reports write it (F6b). */
  impact: Schema.NullOr(Schema.String),
  /** Null: not written yet. */
  limitations: Schema.NullOr(Schema.String),
  /** The observations it rests on, by id, in the order they were given. */
  observationIds: Schema.Array(Schema.String),
  /** The proxy requests it rests on, by Caido id, in order. */
  evidenceIds: Schema.Array(Schema.String),
  author: FindingAuthor,
  /** The planner round that wrote it; null for revision 1. */
  roundId: Schema.NullOr(Schema.String),
  /** The main agent's harness session in that round, when it is known. */
  harnessSessionId: Schema.NullOr(Schema.String),
  /** One line: what this revision changed. */
  whatChanged: Schema.String,
  createdAt: Schema.Finite,
});
export type FindingRevisionView = typeof FindingRevisionView.Type;

/** A report, written from one revision of its finding. Written by F6b; read here. */
export const FindingReportView = Schema.Struct({
  sourceRevision: Schema.Int,
  content: Schema.String,
  reviewNotes: Schema.NullOr(Schema.String),
  /** The reviewer flagged it: it needs the operator's attention. */
  needsOperator: Schema.Boolean,
  createdAt: Schema.Finite,
  /**
   * The submitted report it was accepted from (findings loop F6b-2, A14 P2), and who
   * accepted it: the reviewer, or the operator without a review. Absent for a report not
   * written through the pipeline.
   */
  reportId: Schema.optionalKey(Schema.String),
  acceptedBy: Schema.optionalKey(Schema.Literals(["reviewer", "operator"])),
  /**
   * The identity requests the accepted report cites, and for whom (Follow-ups M; encv
   * R1-n2): what its review session showed. Absent when it cites none.
   */
  identities: Schema.optionalKey(Schema.Array(CitedIdentity)),
});
export type FindingReportView = typeof FindingReportView.Type;

/** Where a finding's newest report stands against the finding. */
export const FindingReportStateName = Schema.Literals([
  "none",
  "current",
  "stale",
]);
export type FindingReportStateName = typeof FindingReportStateName.Type;

export const FindingReportState = Schema.Struct({
  state: FindingReportStateName,
  /** The revision the report was written from; null with no report. */
  sourceRevision: Schema.NullOr(Schema.Int),
  /** The report was flagged as needing the operator. False with no report. */
  needsOperator: Schema.Boolean,
});
export type FindingReportState = typeof FindingReportState.Type;

/**
 * A report's state against its finding, derived and never stored: **current** iff it was
 * written from the finding's revision, **stale** when it was written from an earlier one,
 * **none** with no report.
 */
export const findingReportState = (
  report:
    | { readonly sourceRevision: number; readonly needsOperator: boolean }
    | null
    | undefined,
  revision: number,
): FindingReportState => {
  if (report === null || report === undefined)
    return { state: "none", sourceRevision: null, needsOperator: false };
  return {
    state: report.sourceRevision >= revision ? "current" : "stale",
    sourceRevision: report.sourceRevision,
    needsOperator: report.needsOperator,
  };
};

/**
 * Whether a finding needs the operator (A13, review answer 1): in F6a only a live finding
 * whose report the reviewer flagged *needs your attention*. A stale report does not count
 * while nothing can regenerate it; verification is v2.
 */
export const findingNeedsOperator = (finding: {
  readonly withdrawnAt: number | null;
  readonly report: FindingReportState;
}): boolean => finding.withdrawnAt === null && finding.report.needsOperator;

/** A finding as a list shows it: its current revision's claim, its state and its source. */
export const FindingSummary = Schema.Struct({
  /** `F-12`. */
  findingId: Schema.String,
  number: Schema.Int,
  /** The current revision's claim. */
  claim: Schema.String,
  /** The current revision. */
  revision: Schema.Int,
  /** When it was confirmed: revision 1. */
  createdAt: Schema.Finite,
  withdrawnAt: Schema.NullOr(Schema.Finite),
  withdrawReason: Schema.NullOr(Schema.String),
  report: FindingReportState,
  sourceGoal: Schema.Struct({
    goalId: Schema.String,
    title: Schema.String,
    /** The goal has ended (met, not met or ended by the operator). */
    ended: Schema.Boolean,
  }),
  sourceIntent: Schema.Struct({
    intentId: Schema.String,
    question: Schema.String,
  }),
  /** The attempt whose positive end confirmed it, when one is known. */
  sourceAttemptId: Schema.NullOr(Schema.String),
});
export type FindingSummary = typeof FindingSummary.Type;

/** A target's Findings page (A13). */
export const FindingsView = Schema.Struct({
  /** Needs the operator first, then newest first. */
  findings: Schema.Array(FindingSummary),
  /** How many need the operator ({@link findingNeedsOperator}): said in the page's header. */
  needsYou: Schema.Int,
});
export type FindingsView = typeof FindingsView.Type;

/** How many of a target's findings are live, not withdrawn: the rail's count. */
export const liveFindingCount = (view: FindingsView): number =>
  view.findings.filter((finding) => finding.withdrawnAt === null).length;

/** A marker of the finding intent, with what the confirming worker reported of it. */
export const FindingMarkerView = Schema.Struct({
  kind: Schema.Literals(["present", "absent", "negative_control"]),
  text: Schema.String,
  /** What the confirming attempt's worker reported; null when it reported nothing for it. */
  result: Schema.NullOr(
    Schema.Literals(["observed", "not_observed", "not_checked"]),
  ),
  note: Schema.NullOr(Schema.String),
  /** The requests its accepted report says show the result; empty without a report. */
  requestIds: Schema.Array(Schema.String),
});
export type FindingMarkerView = typeof FindingMarkerView.Type;

/** One attempt of the finding intent, as the trace-back lists it. */
export const FindingAttemptView = Schema.Struct({
  attemptId: Schema.String,
  /** Its place among the intent's attempts, oldest first: "Attempt 2". */
  number: Schema.Int,
  status: Schema.String,
  verdict: Schema.NullOr(Schema.String),
  /** "Claude Code · glm-5.3", as the goal page writes a worker. */
  worker: Schema.String,
  startedAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
});
export type FindingAttemptView = typeof FindingAttemptView.Type;

/**
 * F5's **contested** mark on an observation a finding rests on (F6a review 1, L3, ruled:
 * carry the mark). A finding may rest on a positive whose own triage called it valid while
 * its worker session's result check was dismissed over a request it cites: F5 keeps such a
 * positive counted on purpose, and bit does not decide which check was right. So the
 * finding says so, wherever it names the observation or one of those requests.
 */
export const FindingContestedView = Schema.Struct({
  /** The dismissal's reason, the triager's or the operator's, on one line. Untrusted text. */
  reason: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(TriageDecider),
  /** The attempt whose result it was, when another attempt of the same worker session. */
  byAttemptId: Schema.optionalKey(Schema.String),
  /** The requests this observation cites that the dismissed result check was over. */
  requestIds: Schema.Array(Schema.String),
});
export type FindingContestedView = typeof FindingContestedView.Type;

/** An observation a revision names, possibly another goal's, possibly an ended goal's. */
export const FindingObservationView = Schema.Struct({
  observationId: Schema.String,
  goalId: Schema.String,
  goalTitle: Schema.String,
  goalEnded: Schema.Boolean,
  intentId: Schema.String,
  outcome: Schema.String,
  /** The worker's result line, or its tested claim when it wrote none. */
  line: Schema.String,
  /** Present when F5 marks it contested by its attempt's result check. */
  contested: Schema.optionalKey(FindingContestedView),
});
export type FindingObservationView = typeof FindingObservationView.Type;

/**
 * Where a finding's proofs stand (findings loop F6b-2, A14 P1/P7): **copied** into the
 * finding's own folder; **missing**, recorded as copied but the folder is not there (moved
 * or deleted); **not_copied**, accepted but the copy has not finished — bit finishes it
 * when it next starts.
 */
export const FindingProofsState = Schema.Literals([
  "copied",
  "missing",
  "not_copied",
]);
export type FindingProofsState = typeof FindingProofsState.Type;

/** One proof file of a finding, as its Proofs block lists it. */
export const FindingProofFileView = Schema.Struct({
  /** Its path inside the proofs folder, as the worker named it: `req-5012.http`. */
  name: Schema.String,
  /** Its size on disk; null when it is not there. */
  size: Schema.NullOr(Schema.Int),
  /** Whether it is on disk now: a missing one stays listed, and does not open. */
  present: Schema.Boolean,
  /** The cited request it shows, where its name says: `req-5012`. Null otherwise. */
  requestId: Schema.NullOr(Schema.String),
  /**
   * The exchange it holds, read from its own content ({@link parseHttpCapture}): `GET /path`
   * and the status. Null when the file is not one HTTP exchange, or is not there.
   */
  exchange: Schema.NullOr(HttpExchangeView),
});
export type FindingProofFileView = typeof FindingProofFileView.Type;

/** A finding's proofs: the folder they live in, how it stands, and each file. */
export const FindingProofsView = Schema.Struct({
  /** The folder's absolute path, as bit recorded it. */
  folder: Schema.String,
  state: FindingProofsState,
  files: Schema.Array(FindingProofFileView),
});
export type FindingProofsView = typeof FindingProofsView.Type;

/** One proof file's content, as the page opens it. */
export const FindingProofContentView = Schema.Struct({
  name: Schema.String,
  size: Schema.Int,
  /** As captured, up to {@link FINDING_PROOF_READ_MAX_BYTES}. */
  content: Schema.String,
  /**
   * How many bytes of the file {@link content} is (F6b-2 review 1, n6): the file's size,
   * or where it was cut — on a character boundary, so at most three bytes under the cap.
   */
  shownBytes: Schema.Int,
  /** Cut at {@link FINDING_PROOF_READ_MAX_BYTES}. */
  truncated: Schema.Boolean,
});
export type FindingProofContentView = typeof FindingProofContentView.Type;

/** How much of one proof file the page reads. */
export const FINDING_PROOF_READ_MAX_BYTES = 512 * 1024;

/** A proof file that cannot be read: not one of the finding's, outside its folder, or gone. */
export class FindingProofRefused extends Schema.TaggedError<FindingProofRefused>()(
  "FindingProofRefused",
  {
    findingId: Schema.String,
    reason: Schema.Literals(["not_a_proof", "outside", "missing"]),
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The cited request a proof file shows, read from its name (A14 P1: "the request it shows
 * where known"): the cited id the file is named after — `req-5012.http`, `185.txt` — or
 * the one cited id among its name's parts (`proofs/req-5012-response.txt`). Null when no
 * cited id is in its name, or more than one is: never a guess between two.
 */
export const proofRequestOf = (
  name: string,
  cited: readonly string[],
): string | null => {
  const base = (name.split("/").at(-1) ?? name).replace(/\.[^.]*$/u, "");
  if (cited.includes(base)) return base;
  const parts = new Set(
    base.split(/[^A-Za-z0-9]+/u).filter((part) => part !== ""),
  );
  const joined = new Set(
    base.split(/[^A-Za-z0-9-]+/u).flatMap((part) => {
      const pieces = part.split("-");
      // Every run of the dashed pieces: `req-5012-response` holds `req-5012`.
      const runs: string[] = [];
      for (let from = 0; from < pieces.length; from += 1)
        for (let to = from + 1; to <= pieces.length; to += 1)
          runs.push(pieces.slice(from, to).join("-"));
      return runs;
    }),
  );
  const found = cited.filter((id) => parts.has(id) || joined.has(id));
  return found.length === 1 ? (found[0] ?? null) : null;
};

/**
 * An intent whose observations a finding builds on (A14 P1/P8): one its finding intent was
 * linked to when it was created, or the intent of an observation the shown revision names.
 * Possibly another goal's, possibly an ended goal's.
 */
export const FindingBuiltOnView = Schema.Struct({
  intentId: Schema.String,
  question: Schema.String,
  status: Schema.String,
  goalId: Schema.String,
  goalTitle: Schema.String,
  goalStatus: GoalStatus,
  /** When its goal ended, epoch ms; null while it is open. */
  goalEndedAt: Schema.NullOr(Schema.Finite),
  /** Linked by the finding intent itself, rather than reached through an observation. */
  linked: Schema.Boolean,
  /** All of a linked intent's observations; otherwise the ones the shown revision names. */
  observations: Schema.Array(FindingObservationView),
});
export type FindingBuiltOnView = typeof FindingBuiltOnView.Type;

/** One finding's page (A14), at one revision. */
export const FindingDetailView = Schema.Struct({
  finding: FindingSummary,
  /** The revision on show: the current one, or an old one opened read-only. */
  shown: FindingRevisionView,
  /** Every revision, newest first: the history section's lines. */
  history: Schema.Array(FindingRevisionView),
  /** The newest report, or null. */
  report: Schema.NullOr(FindingReportView),
  /** The finding intent it came from. */
  intent: Schema.Struct({
    intentId: Schema.String,
    goalId: Schema.String,
    question: Schema.String,
    status: Schema.String,
    createdAt: Schema.Finite,
    /** When its goal ended, epoch ms; null while it is open. */
    goalEndedAt: Schema.NullOr(Schema.Finite),
  }),
  markers: Schema.Array(FindingMarkerView),
  attempts: Schema.Array(FindingAttemptView),
  /** The observations the shown revision names, in its order; an unknown id is left out. */
  observations: Schema.Array(FindingObservationView),
  /**
   * The other intents it builds on: the linked ones in their order, then those reached only
   * through {@link observations}.
   */
  builtOn: Schema.Array(FindingBuiltOnView),
  /**
   * Its proofs (findings loop F6b-2, A14 P1/P7), as they stand on disk when read; absent
   * for a finding with no proofs folder recorded.
   */
  proofs: Schema.optionalKey(FindingProofsView),
});
export type FindingDetailView = typeof FindingDetailView.Type;

/** The operator's withdrawal: a reason is required. */
export const FindingWithdrawal = Schema.Struct({
  reason: Schema.String,
});
export type FindingWithdrawal = typeof FindingWithdrawal.Type;

/** No such finding on this target, or no such revision of it. */
export class FindingNotFound extends Schema.TaggedError<FindingNotFound>()(
  "FindingNotFound",
  { findingId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** A withdrawal that cannot be made: no reason, or the finding is already withdrawn. */
export class FindingWithdrawRefused extends Schema.TaggedError<FindingWithdrawRefused>()(
  "FindingWithdrawRefused",
  { findingId: Schema.String, detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The longest a withdrawal reason may be. */
export const WITHDRAW_REASON_MAX_CHARS = 2000;

/* ── Lines for agents ──────────────────────────────────────────────────────── */

/** The longest claim an index line prints before it cuts with an ellipsis. */
export const FINDING_LINE_CLAIM_MAX = 200;

/** Text on one line, cut at a word past `max` code points. */
export const findingOneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  const points = Array.from(line);
  if (points.length <= max) return line;
  const cut = points.slice(0, max).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/** Who dismissed a contested observation's result check, in a line's words. */
const dismisserWords = (contested: FindingContestedView): string =>
  contested.decidedBy === "operator" ? "the operator" : "the triager";

/**
 * A contested observation's mark, as `read_finding` prints it after the observation's line:
 * F5's words, who dismissed which result over which requests, and the dismissal's reason —
 * **whole, and only here** (F6a review 2, L1): a triager's reason opens by describing the
 * requests, so a cut lost the *why*. Each contested request line points here instead
 * ({@link findingContestedRequestWords}).
 */
export const findingContestedWords = (
  contested: FindingContestedView,
): string =>
  `${CONTESTED_MARK}: ${dismisserWords(contested)} dismissed the result ${
    contested.byAttemptId === undefined
      ? "its attempt ended with"
      : `attempt ${contested.byAttemptId} ended with, in the same worker session,`
  } over ${contested.requestIds.length === 1 ? "request" : "requests"} ${contested.requestIds.join(", ")}${
    contested.reason === null
      ? ""
      : ` — "${contested.reason.replace(/\s+/gu, " ").trim()}"`
  }`;

/**
 * What a contested request's own line says (F6a review 2, L1): only which observation's
 * mark it belongs to. The mark, with its reason, is printed once, on that observation.
 */
export const findingContestedRequestWords = (observationId: string): string =>
  `contested — see the mark on ${observationId}`;

/**
 * The requests a revision cites that a contested observation's dismissed result check was
 * over, each with the observation and the mark: what `read_finding` and the page flag.
 */
export const findingContestedRequests = (
  evidenceIds: readonly string[],
  observations: readonly FindingObservationView[],
): ReadonlyMap<
  string,
  { readonly observationId: string; readonly contested: FindingContestedView }
> => {
  const marks = new Map<
    string,
    { readonly observationId: string; readonly contested: FindingContestedView }
  >();
  for (const observation of observations) {
    const contested = observation.contested;
    if (contested === undefined) continue;
    for (const id of contested.requestIds)
      if (evidenceIds.includes(id) && !marks.has(id))
        marks.set(id, { observationId: observation.observationId, contested });
  }
  return marks;
};

/** A report's state in an agent's words: behind, never invalid. */
export const findingReportWords = (
  report: FindingReportState,
  revision: number,
): string => {
  switch (report.state) {
    case "none":
      return "no report yet";
    case "current":
      return report.needsOperator
        ? "report current, flagged for the operator"
        : "report current";
    case "stale":
      return `report behind the finding (written from revision ${String(report.sourceRevision)}, finding at ${String(revision)})${report.needsOperator ? ", flagged for the operator" : ""}`;
  }
};

/** The longest a source goal's title prints in an index line. */
export const FINDING_LINE_GOAL_MAX = 32;

/**
 * A report's state in an index line's fewest words (F6a review 1, n8): `report behind (r1 <
 * r2)` where `read_finding` says it whole. Behind, never invalid.
 */
export const findingReportShortWords = (
  report: FindingReportState,
  revision: number,
): string => {
  const flagged = report.needsOperator ? ", flagged for the operator" : "";
  switch (report.state) {
    case "none":
      return "no report yet";
    case "current":
      return `report current${flagged}`;
    case "stale":
      return `report behind (r${String(report.sourceRevision)} < r${String(revision)})${flagged}`;
  }
};

/**
 * One finding on one line, as every brief's Findings section prints it: id, revision, live
 * or withdrawn with the operator's reason, report state, source goal's title cut short,
 * then the claim cut short. `read_finding` holds the rest.
 */
export const findingIndexLine = (finding: FindingSummary): string => {
  const state =
    finding.withdrawnAt === null
      ? "live"
      : `WITHDRAWN by the operator: ${findingOneLine(finding.withdrawReason ?? "", FINDING_LINE_CLAIM_MAX)}`;
  return `- ${finding.findingId} · r${String(finding.revision)} · ${state} · ${findingReportShortWords(finding.report, finding.revision)} · goal "${findingOneLine(finding.sourceGoal.title, FINDING_LINE_GOAL_MAX)}"${finding.sourceGoal.ended ? " (ended)" : ""} — ${findingOneLine(finding.claim, FINDING_LINE_CLAIM_MAX)}`;
};
