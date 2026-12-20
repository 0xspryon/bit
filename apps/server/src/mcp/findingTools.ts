/**
 * The target's findings, read (findings loop F6a): `list_findings` — the goal agent's, the
 * main agent's and a challenger's — pages the target's findings oldest first, and
 * `read_finding(finding_id, revision?)` — theirs and a worker's — reads one whole, an old
 * revision included. Only the main agent writes one (`update_finding`, `plannerTools.ts`);
 * bit stores revision 1 when a finding intent is confirmed, and the operator withdraws.
 *
 * Findings are the **target's**, not one goal's: a finding another goal confirmed is listed
 * and readable, as the briefs' Findings section lists it.
 */
import {
  findingContestedRequestWords,
  findingContestedRequests,
  findingContestedWords,
  findingOneLine,
  findingReportWords,
  type FindingDetailView,
  type FindingSummary,
  optionalNone,
} from "@bit/contracts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { McpInvocation } from "./invocation";
import {
  countArg,
  listPagingLines,
  pageAfter,
  pageArgs,
  textArg,
  unknownCursorRefusal,
  LIST_PAGE_DEFAULT,
  LIST_PAGE_MAX,
} from "./paging";
import { optionalCount } from "./surfaceReads";

/** A finding read's refusal, in words the agent can act on. */
export class FindingToolRefused extends Schema.TaggedError<FindingToolRefused>()(
  "FindingToolRefused",
  {
    reason: Schema.Literals([
      "unknown_finding",
      "unknown_revision",
      "invalid",
      "unauthorized",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

const refusal = (reason: FindingToolRefused["reason"], detail: string) =>
  new FindingToolRefused({ reason, detail });

/* ── list_findings ─────────────────────────────────────────────────────────── */

export const ListFindingsArgs = Schema.Struct({
  after: optionalNone(Schema.String, {
    description:
      "For the next page: the cursor the page before answered — the last finding id it listed. Omit it (or null) for the first page.",
  }),
  limit: optionalCount(
    `How many findings a page holds at most, 1 to ${String(LIST_PAGE_MAX)}. Omit it (or null) for ${String(LIST_PAGE_DEFAULT)}. A page also stops early rather than grow past what you can read in one piece.`,
  ),
});

export const FindingWire = Schema.Struct({
  finding_id: Schema.String,
  /** The current revision. */
  revision: Schema.Int,
  /** `live`, or `withdrawn` by the operator. */
  status: Schema.Literals(["live", "withdrawn"]),
  /** The operator's reason, when withdrawn; null otherwise. */
  withdraw_reason: Schema.NullOr(Schema.String),
  /** The report's state in words: none yet, current, or behind the finding. */
  report: Schema.String,
  /** The current revision's claim. */
  claim: Schema.String,
  source_goal_id: Schema.String,
  source_intent_id: Schema.String,
});

export const ListFindingsOutcome = Schema.Struct({
  target_id: Schema.String,
  /** Oldest first. */
  findings: Schema.Array(FindingWire),
  total: Schema.Int,
  returned: Schema.Int,
  remaining: Schema.Int,
  next: Schema.NullOr(Schema.String),
  cursor: Schema.NullOr(Schema.String),
});

export const ListFindings = Tool.make("list_findings", {
  description: [
    "The target's findings: what a finding intent confirmed, whichever goal it came",
    "from. Each is a claim bit stored when its finding intent completed Positive, at",
    "revision 1, and the main agent may qualify it since. Withdrawn ones are listed",
    "too, with the operator's reason: a withdrawn finding is not to be pursued again.",
    "",
    "Each entry names the finding's id, its current revision, whether it is live, its",
    "report's state and its claim. read_finding(finding_id) reads one whole: the",
    "observations and requests it rests on, its impact and limits, and its history.",
    "",
    ...listPagingLines("finding"),
  ].join("\n"),
  parameters: ListFindingsArgs,
  success: ListFindingsOutcome,
  failure: FindingToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

const findingWire = (finding: FindingSummary): typeof FindingWire.Type => ({
  finding_id: finding.findingId,
  revision: finding.revision,
  status: finding.withdrawnAt === null ? "live" : "withdrawn",
  withdraw_reason: finding.withdrawReason,
  report: findingReportWords(finding.report, finding.revision),
  claim: finding.claim,
  source_goal_id: finding.sourceGoal.goalId,
  source_intent_id: finding.sourceIntent.intentId,
});

/* ── read_finding ──────────────────────────────────────────────────────────── */

export const ReadFindingArgs = Schema.Struct({
  finding_id: Schema.NonEmptyString.annotate({
    description:
      "The finding, by its id as list_findings or your briefing prints it: F-1, F-2 …",
  }),
  revision: optionalCount(
    "An older revision to read, read-only: a whole number from 1 to the current one. Omit it (or null) for the current revision.",
  ),
});

export const FindingRevisionWire = Schema.Struct({
  revision: Schema.Int,
  claim: Schema.String,
  /** Null: not written yet. */
  impact: Schema.NullOr(Schema.String),
  /** Null: not written yet. */
  limitations: Schema.NullOr(Schema.String),
  observation_ids: Schema.Array(Schema.String),
  /** The proxy requests it rests on, by Caido id. */
  evidence_ids: Schema.Array(Schema.String),
  /** `bit` for revision 1, `planner` for one the main agent wrote. */
  author: Schema.Literals(["bit", "planner"]),
  /** The planner round that wrote it; null for bit's. */
  round_id: Schema.NullOr(Schema.String),
  what_changed: Schema.String,
});

export const ReadFindingOutcome = Schema.Struct({
  finding_id: Schema.String,
  /** The finding's current revision: the one `update_finding`'s `base_revision` names. */
  current_revision: Schema.Int,
  /** The revision this answer shows; older than the current one when one was asked for. */
  shown: FindingRevisionWire,
  status: Schema.Literals(["live", "withdrawn"]),
  withdraw_reason: Schema.NullOr(Schema.String),
  /** The report's state in words, judged against the current revision. */
  report: Schema.String,
  source_goal_id: Schema.String,
  source_intent_id: Schema.String,
  /** The attempt whose positive end confirmed it, when one is known. */
  source_attempt_id: Schema.NullOr(Schema.String),
  /**
   * The observations the shown revision rests on, one line each: `- [id] outcome — line`
   * with its goal when it is another goal's, and F5's contested mark when its attempt's
   * result check was dismissed over a request it cites.
   */
  observations: Schema.Array(Schema.String),
  /**
   * The shown revision's evidence ids that a contested observation's dismissed result check
   * was over, one line each with the mark; empty when none is (F6a review 1, L3).
   */
  contested_requests: Schema.Array(Schema.String),
  /**
   * Newest first: the operator's withdrawal when there is one — its own line, not a
   * revision — then every revision, `revision N · author · what changed`.
   */
  history: Schema.Array(Schema.String),
});

export const ReadFinding = Tool.make("read_finding", {
  description: [
    "One finding of this target, whole: its claim, impact and limitations, the",
    "observations and proxy requests it rests on, whether the operator withdrew it,",
    "its report's state, and every revision with what each changed.",
    "",
    "An observation or request marked contested rests on a positive whose worker's",
    "own result check was dismissed over that request: it still counts, but read why",
    "before you build on it.",
    "",
    "current_revision is the one update_finding's base_revision must name. With",
    "revision, an older one is shown instead, read-only. Read-only.",
  ].join("\n"),
  parameters: ReadFindingArgs,
  success: ReadFindingOutcome,
  failure: FindingToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** The shown revision on the wire. */
export const findingRevisionWire = (
  shown: FindingDetailView["shown"],
): typeof FindingRevisionWire.Type => ({
  revision: shown.revision,
  claim: shown.claim,
  impact: shown.impact,
  limitations: shown.limitations,
  observation_ids: [...shown.observationIds],
  evidence_ids: [...shown.evidenceIds],
  author: shown.author,
  round_id: shown.roundId,
  what_changed: shown.whatChanged,
});

/** `read_finding`'s answer for a detail the store read. */
export const readFindingAnswer = (
  detail: FindingDetailView,
): typeof ReadFindingOutcome.Type => ({
  finding_id: detail.finding.findingId,
  current_revision: detail.finding.revision,
  shown: findingRevisionWire(detail.shown),
  status: detail.finding.withdrawnAt === null ? "live" : "withdrawn",
  withdraw_reason: detail.finding.withdrawReason,
  report: findingReportWords(detail.finding.report, detail.finding.revision),
  source_goal_id: detail.finding.sourceGoal.goalId,
  source_intent_id: detail.finding.sourceIntent.intentId,
  source_attempt_id: detail.finding.sourceAttemptId,
  observations: detail.observations.map(
    (observation) =>
      `- [${observation.observationId}] ${observation.outcome}${observation.goalId === detail.finding.sourceGoal.goalId ? "" : ` (goal ${observation.goalId}${observation.goalEnded ? ", ended" : ""})`} — ${findingOneLine(observation.line, 300)}${observation.contested === undefined ? "" : ` · ${findingContestedWords(observation.contested)}`}`,
  ),
  contested_requests: [
    ...findingContestedRequests(detail.shown.evidenceIds, detail.observations),
  ].map(
    ([id, mark]) =>
      `- ${id}, cited by ${mark.observationId}: ${findingContestedRequestWords(mark.observationId)}`,
  ),
  history: [
    // The withdrawal is its own line, never a revision (F6a review 1, L2).
    ...(detail.finding.withdrawnAt === null
      ? []
      : [
          `withdrawn by the operator · ${new Date(detail.finding.withdrawnAt).toISOString()} · "${findingOneLine(detail.finding.withdrawReason ?? "", 300)}" · not a revision: revision ${String(detail.finding.revision)} stays the current one`,
        ]),
    ...detail.history.map(
      (revision) =>
        `revision ${String(revision.revision)} · ${revision.author === "bit" ? "bit" : `planner, round ${revision.roundId ?? "?"}`} · ${findingOneLine(revision.whatChanged, 300)}`,
    ),
  ],
});

/* ── Handlers ──────────────────────────────────────────────────────────────── */

const unavailable =
  (tool: string, targetId: string) => (error: { readonly _tag: string }) =>
    Effect.andThen(
      Effect.logError(`${tool} could not reach the store`, {
        targetId,
        failure: error._tag,
        cause: error,
      }),
      Effect.fail(
        refusal(
          "unavailable",
          "this target's record could not be reached, so nothing was read; the same call can be sent again",
        ),
      ),
    );

/** `list_findings`' handler: the goal agent's, the main agent's and a challenger's. */
export const listFindingsHandler = (stores: TargetStores["Service"]) =>
  Effect.fn("list_findings")(function* (input: typeof ListFindingsArgs.Type) {
    const caller = yield* McpInvocation;
    switch (caller._tag) {
      case "round":
      case "challenger":
      case "goal":
        break;
      default:
        return yield* refusal(
          "unauthorized",
          "list_findings is the goal agent's and a planner stage's, and this credential is neither; nothing was read. Do not call it from this session: the findings you need are in your brief.",
        );
    }
    const args = pageArgs(input);
    if ("refusal" in args) return yield* refusal("invalid", args.refusal);
    const all = yield* withTargetStore(stores, caller.targetId, (store) =>
      store.findingSummaries(caller.targetId),
    ).pipe(Effect.catch(unavailable("list_findings", caller.targetId)));
    const page = pageAfter(all, (finding) => finding.findingId, args, {
      wholeRead: (finding) =>
        `read_finding("${finding.findingId}") reads it whole.`,
      what: "finding",
      call: (rest) => `list_findings(${rest})`,
    });
    if (page === undefined)
      return yield* refusal(
        "invalid",
        unknownCursorRefusal("finding", args.after ?? "", caller.targetId),
      );
    const { listed, ...fields } = page;
    return {
      target_id: caller.targetId,
      ...fields,
      findings: listed.map(findingWire),
    };
  });

/** `read_finding`'s handler: the goal agent's, a planner stage's and a worker's. */
export const readFindingHandler = (stores: TargetStores["Service"]) =>
  Effect.fn("read_finding")(function* (input: typeof ReadFindingArgs.Type) {
    const caller = yield* McpInvocation;
    // The report reviewer reads a finding bit already holds too (findings loop F6b-1).
    switch (caller._tag) {
      case "attempt":
      case "round":
      case "challenger":
      case "goal":
      case "reviewer":
        break;
      default:
        return yield* refusal(
          "unauthorized",
          "read_finding is a worker's, a planner stage's, the goal agent's and the report reviewer's, and this credential is none of those; nothing was read. Do not call it from this session: work from what your brief gives you.",
        );
    }
    const revision = countArg(input.revision, 1);
    if (revision === "invalid")
      return yield* refusal(
        "invalid",
        `revision is a whole number from 1, and ${JSON.stringify(input.revision)} is not one; leave it out for the current revision. Nothing was read.`,
      );
    const findingId = textArg(input.finding_id) ?? input.finding_id;
    const read = yield* withTargetStore(stores, caller.targetId, (store) =>
      Effect.gen(function* () {
        const current = yield* store.findingDetail(caller.targetId, findingId);
        if (current === undefined || revision === undefined) return current;
        if (revision > current.finding.revision) return "no_revision" as const;
        return yield* store.findingDetail(caller.targetId, findingId, revision);
      }),
    ).pipe(Effect.catch(unavailable("read_finding", caller.targetId)));
    if (read === undefined)
      return yield* refusal(
        "unknown_finding",
        `'${findingId}' is not a finding of this target; nothing was read. list_findings lists them by id.`,
      );
    if (read === "no_revision")
      return yield* refusal(
        "unknown_revision",
        `${findingId} has no revision ${String(revision)}; nothing was read. Leave revision out for the current one.`,
      );
    return readFindingAnswer(read);
  });
