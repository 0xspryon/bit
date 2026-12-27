/**
 * A target's constraints (surface tree ST3b-2): rules agents are given per node of the
 * surface tree, inherited down it.
 *
 * - **Where one sits.** On one node, or on **the whole target** (`nodePath: null`), which
 *   every host inherits. A constraint reaches every intent that names its node or a node
 *   below it — never one above it, and never a sibling.
 * - **Two kinds.** `behavioural` says how the target behaves (a rate limit, a lockout).
 *   `policy` narrows what may be tested (out of scope, do not touch). Only the operator
 *   approves a `policy`.
 * - **Who writes.** A worker proposes one (`propose_constraint`); the operator writes one in
 *   the app, approved on save, or says one in a goal chat, where the goal agent saves it for
 *   them, approved at once too (`save_constraint`, round savepause1). Nobody else writes:
 *   the butler and the planners judge and read.
 * - **The states.** `pending` (a worker's proposal, shown only to the butler of the goal it
 *   was proposed in) → `approved`, or → `operator_review` (shown only to the operator) →
 *   `approved` | `rejected`; `approved` → `retired`. Deleting removes the row.
 * - **The revision.** One number per target, moved by every change to what agents are given:
 *   an approval, an edit, a move, a retirement, and the deletion of an approved one. An
 *   attempt is stamped with the revision its system prompt was built at.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { SavedFromChat } from "./facts";

export const ConstraintKind = Schema.Literals(["behavioural", "policy"]);
export type ConstraintKind = typeof ConstraintKind.Type;

export const ConstraintStatus = Schema.Literals([
  "pending",
  "operator_review",
  "approved",
  "rejected",
  "retired",
]);
export type ConstraintStatus = typeof ConstraintStatus.Type;

/** What a screen calls each kind. */
export const CONSTRAINT_KIND_LABELS: Readonly<Record<ConstraintKind, string>> =
  { behavioural: "Behavioural", policy: "Policy" };

/** The two kinds in one line, wherever one is chosen. */
export const CONSTRAINT_KINDS_HINT =
  "Policy: narrows what may be tested (out of scope, do not touch). Behavioural: how the target behaves (limits, lockouts).";

/** The longest rule, why, remark and reason: a few sentences each. */
export const MAX_CONSTRAINT_RULE_CHARS = 1000;
export const MAX_CONSTRAINT_WHY_CHARS = 1000;
/** How many citations one proposal carries at most. */
export const MAX_CONSTRAINT_EVIDENCE = 10;

/** How the whole target is named wherever a node's path would stand. */
export const WHOLE_TARGET_LABEL = "Whole target";

export const ConstraintRule = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_CONSTRAINT_RULE_CHARS),
);
export const ConstraintWhy = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_CONSTRAINT_WHY_CHARS),
);

/** What a proposal rests on: an observation of the target, or a stored proxy request. */
export const ConstraintEvidence = Schema.Struct({
  kind: Schema.Literals(["observation", "request"]),
  /** An observation id, or the proxy's id of a stored request. */
  ref: Schema.String,
  /** For an observation: the goal and intent it was recorded under, so a page can link it. */
  goalId: Schema.optionalKey(Schema.String),
  intentId: Schema.optionalKey(Schema.String),
});
export type ConstraintEvidence = typeof ConstraintEvidence.Type;

/** An intent a constraint blocked: one whose attempt ended `constraint_prohibited` on it. */
export const BlockedIntent = Schema.Struct({
  intentId: Schema.String,
  question: Schema.String,
  goalId: Schema.String,
  goalTitle: Schema.String,
});
export type BlockedIntent = typeof BlockedIntent.Type;

/** The worker that proposed a constraint, as the page names it. */
export const ConstraintProposer = Schema.Struct({
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  intentId: Schema.NullOr(Schema.String),
  intentQuestion: Schema.NullOr(Schema.String),
  attemptId: Schema.NullOr(Schema.String),
  /** The attempt's number within its intent, from 1. */
  attemptNumber: Schema.NullOr(Schema.Int),
  /** The harness instance and the model the worker ran on, by id; a page names them. */
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type ConstraintProposer = typeof ConstraintProposer.Type;

/** One constraint as the Constraints view shows it. */
export const ConstraintView = Schema.Struct({
  id: Schema.String,
  kind: ConstraintKind,
  /** `approved`, or `operator_review` for one that waits for the operator. */
  status: Schema.Literals(["approved", "operator_review"]),
  rule: Schema.String,
  why: Schema.NullOr(Schema.String),
  /** The node it sits on, by path as the tree stands; null for the whole target. */
  nodePath: Schema.NullOr(Schema.String),
  /** The worker that proposed it; null for one the operator wrote. */
  proposer: Schema.NullOr(ConstraintProposer),
  /** Set when the goal agent saved it from the operator's message; else absent. */
  fromChat: Schema.optionalKey(SavedFromChat),
  evidence: Schema.Array(ConstraintEvidence),
  /** Why it was sent to the operator, in the words of whoever sent it (`sentBy`). */
  remark: Schema.NullOr(Schema.String),
  /**
   * Who sent one waiting for the operator: its goal's butler, or its goal's end before the
   * butler judged it (surface tree ST3c, L6). Null on an approved one, and on one that
   * waited before this was recorded.
   */
  sentBy: Schema.NullOr(Schema.Literals(["butler", "goal_end"])),
  /** The approved constraint the butler judged it a duplicate of, when it still exists. */
  duplicateOf: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      rule: Schema.String,
      nodePath: Schema.NullOr(Schema.String),
      decidedBy: Schema.NullOr(Schema.Literals(["operator", "butler"])),
      decidedAt: Schema.NullOr(Schema.Finite),
    }),
  ),
  /** Who approved it. Null while it waits. */
  decidedBy: Schema.NullOr(Schema.Literals(["operator", "butler"])),
  decidedAt: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,
  /** When an approved rule was last edited or moved, if it was. */
  editedAt: Schema.NullOr(Schema.Finite),
  /** The intents that ended blocked by it. */
  blocked: Schema.Array(BlockedIntent),
  /**
   * How many workers run now where it reaches (approved) or would reach (waiting): what an
   * approval or a change steers.
   */
  runningReached: Schema.Int,
});
export type ConstraintView = typeof ConstraintView.Type;

/** The approved constraints of one node. */
export const ConstraintGroup = Schema.Struct({
  /** The node's path; null for the whole target, which is the first group. */
  nodePath: Schema.NullOr(Schema.String),
  constraints: Schema.Array(ConstraintView),
});
export type ConstraintGroup = typeof ConstraintGroup.Type;

/** A target's constraints as the view lists them. */
export const ConstraintsView = Schema.Struct({
  targetId: Schema.String,
  /** The target's constraint revision. */
  revision: Schema.Int,
  /** Waiting for the operator, oldest first: given to no agent until approved. */
  waiting: Schema.Array(ConstraintView),
  /** Approved, by node in tree order, the whole target first. */
  approved: Schema.Array(ConstraintGroup),
  /** How many proposals are still with their goal's butler. */
  withButler: Schema.Int,
  /** Every node path of the target, in tree order: what the node field completes from. */
  nodePaths: Schema.Array(Schema.String),
});
export type ConstraintsView = typeof ConstraintsView.Type;

/**
 * Where a constraint applies, as a request names it: a node's path, or `null` for the whole
 * target. A blank path is the whole target too.
 */
const NodePathInput = Schema.NullOr(Schema.String);

/** The operator writes a constraint: approved on save. */
export const ConstraintDraft = Schema.Struct({
  nodePath: NodePathInput,
  kind: ConstraintKind,
  rule: ConstraintRule,
  why: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ConstraintDraft = typeof ConstraintDraft.Type;

/** Approve one that waits, as proposed or with the operator's wording. */
export const ConstraintApproval = Schema.Struct({
  rule: Schema.optional(ConstraintRule),
  why: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ConstraintApproval = typeof ConstraintApproval.Type;

/**
 * Reject one that waits. The reason is required: one that is missing or blank is refused by
 * the route with {@link ConstraintReasonRequired}, in a sentence.
 */
export const ConstraintRejection = Schema.Struct({
  reason: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_CONSTRAINT_WHY_CHARS)),
  ),
});
export type ConstraintRejection = typeof ConstraintRejection.Type;

/** Edit an approved rule's wording. A new revision. */
export const ConstraintEdit = Schema.Struct({
  rule: ConstraintRule,
  why: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ConstraintEdit = typeof ConstraintEdit.Type;

/** Move an approved rule to another node, or to the whole target. A new revision. */
export const ConstraintMove = Schema.Struct({ nodePath: NodePathInput });
export type ConstraintMove = typeof ConstraintMove.Type;

/** A rejection came without a reason. Nothing was rejected. */
export class ConstraintReasonRequired extends Schema.TaggedError<ConstraintReasonRequired>()(
  "ConstraintReasonRequired",
  { detail: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** No constraint of this id is on the page: never saved, rejected, retired or deleted. */
export class ConstraintNotFound extends Schema.TaggedError<ConstraintNotFound>()(
  "ConstraintNotFound",
  { constraintId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The move could not be made: the constraint is not in the state it needs, or the node path
 * names no node (`nearest` then lists the closest that exist).
 */
export class ConstraintMoveRefused extends Schema.TaggedError<ConstraintMoveRefused>()(
  "ConstraintMoveRefused",
  {
    constraintId: Schema.String,
    detail: Schema.String,
    nearest: Schema.Array(Schema.String),
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/* ── What agents read ──────────────────────────────────────────────────────── */

/** One approved constraint as an agent is given it. */
export interface GivenConstraint {
  readonly id: string;
  readonly kind: ConstraintKind;
  readonly rule: string;
  /** The node it sits on; null for the whole target. */
  readonly nodePath: string | null;
}

/** A node's name in a list of constraints: its path, or the whole target. */
export const constraintNodeLabel = (nodePath: string | null): string =>
  nodePath ?? "the whole target";

/**
 * Constraints grouped by node, one group per node in the order given, as lines: the node,
 * then each of its rules with its id and kind. What a worker's prompt, a briefing and
 * `read_constraints` all print, so a rule reads the same wherever an agent meets it.
 */
export const constraintLines = (
  constraints: readonly GivenConstraint[],
): readonly string[] => {
  const groups = new Map<string | null, GivenConstraint[]>();
  for (const each of constraints) {
    const list = groups.get(each.nodePath) ?? [];
    list.push(each);
    groups.set(each.nodePath, list);
  }
  const lines: string[] = [];
  for (const [nodePath, list] of groups) {
    lines.push(
      nodePath === null
        ? "On the whole target:"
        : `On ${nodePath} and everything under it:`,
    );
    for (const each of list)
      lines.push(
        `- [${each.id} · ${each.kind}] ${each.rule.replace(/\s+/gu, " ").trim()}`,
      );
  }
  return lines;
};

/**
 * What changed between the constraints a session was given and those that reach it now, as
 * lines; empty when nothing did. A rule that is new or reads differently is printed whole; one
 * that no longer reaches the session is named as no longer applying.
 */
export const constraintChangeLines = (
  given: readonly GivenConstraint[],
  now: readonly GivenConstraint[],
): readonly string[] => {
  const before = new Map(given.map((each) => [each.id, each]));
  const after = new Map(now.map((each) => [each.id, each]));
  const added = now.filter((each) => !before.has(each.id));
  const changed = now.filter((each) => {
    const was = before.get(each.id);
    return (
      was !== undefined && (was.rule !== each.rule || was.kind !== each.kind)
    );
  });
  const gone = given.filter((each) => !after.has(each.id));
  return [
    ...(added.length === 0
      ? []
      : ["Now applies to you:", ...constraintLines(added)]),
    ...(changed.length === 0
      ? []
      : ["Changed, and now reads:", ...constraintLines(changed)]),
    ...(gone.length === 0
      ? []
      : [
          "No longer applies to you:",
          ...gone.map(
            (each) =>
              `- [${each.id} · ${each.kind}] ${each.rule.replace(/\s+/gu, " ").trim()}`,
          ),
        ]),
  ];
};
