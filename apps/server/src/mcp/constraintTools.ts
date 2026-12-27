/**
 * The constraint tools (surface tree ST3b-2): one definition each, on the endpoints of the
 * roles `ROLE_TOOLS` gives them to.
 *
 * - `propose_constraint` — a **worker** proposes a rule about how the target may be tested.
 *   Saved `pending`: it binds nobody, and only its goal's butler reads it.
 * - `judge_constraint` — the **butler** approves a behavioural proposal of its own goal,
 *   hands one to the operator, or marks one a duplicate of an approved constraint. The store
 *   refuses its approval of a `policy`: only the operator approves those.
 * - `read_constraints(path?)` — every planner stage, the butler, the goal agent and a worker
 *   read the **approved** constraints on one node, above it and below it. A pending proposal
 *   and one waiting for the operator are in nobody's read: the butler's inbox holds the
 *   first, the operator's Constraints view the second.
 *
 * ## Who is told, and when
 *
 * An approval changes what running workers are bound by. The store answers which attempts
 * to tell (`ConstraintChange.notices`) and tells nobody — its transaction does no harness
 * work — so `judge_constraint` hands the change to {@link ConstraintNotices} **after** the
 * commit. Where this process runs no worker there is nobody to tell.
 *
 * ## Write authority
 *
 * A proposal is an attempt's write and a judgement a round's: the store checks the
 * credential's fence in the transaction that writes, so a superseded attempt or round is
 * refused (`stale`) whatever the endpoint let through.
 */
import {
  CONSTRAINT_KINDS_HINT,
  ConstraintKind,
  ConstraintRule,
  ConstraintWhy,
  MAX_CONSTRAINT_EVIDENCE,
  MAX_CONSTRAINT_RULE_CHARS,
  MAX_CONSTRAINT_WHY_CHARS,
  constraintLines,
  isNullWord,
  optionalNone,
  optionalNoneId,
} from "@bit/contracts";
import { POLICY_KIND_RULE } from "@bit/prompts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import type { CallerContext, ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { ConstraintNotices } from "../run/steering";
import { McpInvocation } from "./invocation";

/** A constraint tool's refusal, in words the agent can act on. */
export class ConstraintToolRefused extends Schema.TaggedError<ConstraintToolRefused>()(
  "ConstraintToolRefused",
  {
    reason: Schema.Literals([
      // The store's own (`ConstraintWriteRefused`).
      "conflict",
      "stale",
      "unknown",
      "wrong_state",
      "policy",
      "evidence",
      "unknown_path",
      "invalid",
      // The endpoint's.
      "unauthorized",
      "unavailable",
      "task_unread",
      "intents_unread",
    ]),
    detail: Schema.String,
    /** The nearest node paths that exist, for `unknown_path`; empty otherwise. */
    nearest: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const constraintRefused = (
  reason: ConstraintToolRefused["reason"],
  detail: string,
  nearest: readonly string[] = [],
) => new ConstraintToolRefused({ reason, detail, nearest: [...nearest] });

const STORE_REASONS: ReadonlySet<string> = new Set([
  "conflict",
  "stale",
  "unknown",
  "wrong_state",
  "policy",
  "evidence",
  "unknown_path",
  "invalid",
]);

/** The store's failures as the tool's refusal: its own sentence, or "could not be reached". */
const asRefusal =
  (consequence: string) =>
  (error: {
    readonly _tag: string;
    readonly reason?: string;
    readonly detail?: string;
    readonly message?: string;
    readonly nearest?: readonly string[];
  }): ConstraintToolRefused =>
    error._tag === "ConstraintWriteRefused" &&
    error.reason !== undefined &&
    STORE_REASONS.has(error.reason)
      ? constraintRefused(
          error.reason as ConstraintToolRefused["reason"],
          error.detail ?? error.message ?? consequence,
          error.nearest ?? [],
        )
      : error._tag === "SurfaceRefused"
        ? constraintRefused(
            error.reason === "unknown_path" ? "unknown_path" : "invalid",
            `${error.detail ?? error.message ?? "that path could not be read"} ${consequence}`,
            error.nearest ?? [],
          )
        : constraintRefused(
            "unavailable",
            `this target's record could not be reached, so ${consequence}; the same call can be sent again`,
          );

const onStore = <A>(
  stores: TargetStores["Service"],
  targetId: string,
  tool: string,
  consequence: string,
  body: (store: ObservationStore["Service"]) => Effect.Effect<
    A,
    {
      readonly _tag: string;
      readonly reason?: string;
      readonly detail?: string;
      readonly message?: string;
      readonly nearest?: readonly string[];
    }
  >,
): Effect.Effect<A, ConstraintToolRefused> =>
  withTargetStore(stores, targetId, body).pipe(
    Effect.catch((error) => {
      const refusal = asRefusal(consequence)(error);
      return refusal.reason === "unavailable"
        ? Effect.andThen(
            Effect.logError(`${tool} could not reach the store`, {
              targetId,
              failure: error._tag,
              cause: error,
            }),
            Effect.fail(refusal),
          )
        : Effect.fail(refusal);
    }),
  );

/**
 * A trimmed text parameter whose advertised side is a plain bounded string:
 * what the tool advertises is the side the agent sends.
 */
const advertisedText = <S extends Schema.Codec<string, string>>(
  decoded: S,
  maxLength: number,
  description: string,
) =>
  Schema.String.annotate({ description })
    .check(Schema.isMaxLength(maxLength))
    .pipe(Schema.decodeTo(decoded));

const NODE_DESCRIPTION =
  "The node the rule holds on, by its path exactly as bit prints it: a host (shop.test:8080), a path under it (shop.test:8080/admin), an operation (POST shop.test:8080/admin/users). It holds on that node and everything under it. Omit it (or null) for the whole target.";

/* ── propose_constraint ──────────────────────────────────────────────────────── */

export const ProposeConstraintArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and proposes nothing twice; a new value for a new constraint.",
  }),
  kind: ConstraintKind.annotate({
    description: `${CONSTRAINT_KINDS_HINT} ${POLICY_KIND_RULE}`,
  }),
  node: optionalNone(Schema.String, { description: NODE_DESCRIPTION }),
  rule: advertisedText(
    ConstraintRule,
    MAX_CONSTRAINT_RULE_CHARS,
    `The rule, as every worker it reaches will read it: one or two sentences a worker can follow, at most ${String(MAX_CONSTRAINT_RULE_CHARS)} characters. Say the limit or the thing not to do, not what you tested.`,
  ),
  why: advertisedText(
    ConstraintWhy,
    MAX_CONSTRAINT_WHY_CHARS,
    `Why it holds: what you saw, or what goes wrong without it. For the butler and the operator who decide; at most ${String(MAX_CONSTRAINT_WHY_CHARS)} characters.`,
  ),
  evidence: optionalNone(
    Schema.Array(
      Schema.Struct({
        observation_id: optionalNoneId(Schema.String, {
          description:
            "An observation that shows the rule, by the id record_observation returned.",
        }),
        caido_id: optionalNoneId(Schema.String, {
          description: "A stored proxy request that shows the rule, by its id.",
        }),
      }),
    ),
    {
      description: `What shows the rule: up to ${String(MAX_CONSTRAINT_EVIDENCE)} entries, each { "observation_id": "obs_…" } or { "caido_id": "<request id>" }. A behavioural constraint needs at least one; a policy constraint may have none.`,
    },
  ),
});

export const ProposeConstraintOutcome = Schema.Struct({
  constraint_id: Schema.String,
  /** `pending` when proposed; on a retry, where it stands now. */
  status: Schema.String,
  note: Schema.String,
  replayed: Schema.Boolean,
});

/** What a worker is told once its proposal is saved. */
export const CONSTRAINT_PROPOSED_NOTE =
  "Proposed. It is not in force and binds nobody yet: the goal's butler judges it in the next planner round, and a policy constraint goes on to the operator. bit tells you if it starts to apply to you. Nothing waits on this: carry on.";

/**
 * What a worker is told when its goal had already ended (ST3c fix 1, RV-L6): no butler will
 * judge it, so it went to the operator.
 */
export const CONSTRAINT_PROPOSED_GOAL_ENDED_NOTE =
  "Proposed, but this goal has ended, so no butler will judge it: it went to the operator, who decides. It is not in force and binds nobody yet. Nothing waits on this: carry on.";

const PROPOSAL_REPLAY_NOTES: Readonly<Record<string, string>> = {
  pending: CONSTRAINT_PROPOSED_NOTE,
  operator_review:
    "You proposed this before; the butler sent it to the operator, who has not decided. Nothing was proposed again.",
  approved:
    "You proposed this before and it was approved: it is in force. Nothing was proposed again.",
  rejected:
    "You proposed this before and the operator rejected it: it binds nobody. Nothing was proposed again.",
  retired:
    "You proposed this before; it was approved and later retired: it binds nobody now. Nothing was proposed again.",
};

export const ProposeConstraint = Tool.make("propose_constraint", {
  description: [
    "Propose a constraint: a rule about how this target may be tested that every later",
    "worker on a node must follow. It is saved as a proposal and you carry on at once.",
    "A proposal binds nobody: the goal's butler approves a behavioural one in the next",
    "planner round, and only the operator approves a policy one.",
    "",
    "kind:",
    "  behavioural — how the target behaves that a test must respect: a rate limit, a",
    "                lockout, a reset. Needs evidence: an observation you recorded, or a",
    "                stored proxy request.",
    "  policy      — what must not be tested or done. Any rule that reduces what may be",
    "                tested is policy, whatever its reason.",
    "",
    "node is where it holds: that node and everything under it. Leave it out for the",
    "whole target. A path that names no node is refused with the nearest paths that",
    "exist. Propose it on the highest node it is true for, and no higher.",
    "",
    "Not for what you found out about the target — that is an observation — and not for",
    "your own plan. operation_id is yours: reuse it to retry safely.",
  ].join("\n"),
  parameters: ProposeConstraintArgs,
  success: ProposeConstraintOutcome,
  failure: ConstraintToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

const blankOrNull = (value: string | undefined): boolean =>
  value === undefined || value.trim() === "" || isNullWord(value);

/** `propose_constraint`'s body, for an attempt's credential. */
export const proposeConstraintFor = (
  stores: TargetStores["Service"],
  caller: CallerContext,
  input: typeof ProposeConstraintArgs.Type,
) =>
  Effect.gen(function* () {
    if (caller._tag !== "attempt")
      return yield* constraintRefused(
        "unauthorized",
        "propose_constraint is a worker's tool, and this credential is not a worker attempt's; nothing was proposed",
      );
    const evidence: { kind: "observation" | "request"; ref: string }[] = [];
    for (const each of input.evidence ?? []) {
      const observation = blankOrNull(each.observation_id)
        ? undefined
        : each.observation_id?.trim();
      const request = blankOrNull(each.caido_id)
        ? undefined
        : each.caido_id?.trim();
      if ((observation === undefined) === (request === undefined))
        return yield* constraintRefused(
          "invalid",
          'each evidence entry names exactly one thing: { "observation_id": "obs_…" } or { "caido_id": "<request id>" }. Nothing was proposed.',
        );
      evidence.push(
        observation !== undefined
          ? { kind: "observation", ref: observation }
          : { kind: "request", ref: request ?? "" },
      );
    }
    if (evidence.length > MAX_CONSTRAINT_EVIDENCE)
      return yield* constraintRefused(
        "invalid",
        `a constraint cites at most ${String(MAX_CONSTRAINT_EVIDENCE)} things and this one cited ${String(evidence.length)}; nothing was proposed`,
      );
    const proposed = yield* onStore(
      stores,
      caller.targetId,
      "propose_constraint",
      "nothing was proposed",
      (store) =>
        store.proposeConstraint(
          {
            targetId: caller.targetId,
            callerScope: caller.callerScope,
            intentId: caller.intentId,
            attemptId: caller.attemptId,
            attemptFence: caller.attemptFence,
          },
          {
            operationId: input.operation_id,
            kind: input.kind,
            nodePath: blankOrNull(input.node)
              ? null
              : (input.node?.trim() ?? null),
            rule: input.rule,
            why: input.why,
            evidence,
          },
        ),
    );
    return {
      constraint_id: proposed.id,
      status: proposed.status,
      note: proposed.replayed
        ? (PROPOSAL_REPLAY_NOTES[proposed.status] ?? CONSTRAINT_PROPOSED_NOTE)
        : proposed.status === "operator_review"
          ? CONSTRAINT_PROPOSED_GOAL_ENDED_NOTE
          : CONSTRAINT_PROPOSED_NOTE,
      replayed: proposed.replayed,
    };
  });

/* ── judge_constraint ────────────────────────────────────────────────────────── */

export const JudgeConstraintArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and judges nothing twice.",
  }),
  constraint_id: Schema.NonEmptyString.annotate({
    description:
      "The proposal, by the constraint_id your inbox lists it under.",
  }),
  decision: Schema.Literals(["approve", "to_operator", "duplicate"]).annotate({
    description:
      "approve: a behavioural rule its evidence shows. to_operator: a policy rule, or one you are not sure of. duplicate: an approved constraint already says it (name that one in duplicate_of).",
  }),
  duplicate_of: optionalNoneId(Schema.String, {
    description:
      "Only with decision duplicate: the id of the approved constraint that already says it. Left out otherwise.",
  }),
  remark: optionalNone(Schema.String, {
    description: `Why you decided so, in a sentence the operator reads beside the proposal; at most ${String(MAX_CONSTRAINT_WHY_CHARS)} characters. Give one with to_operator and with duplicate.`,
  }),
});

export const JudgeConstraintOutcome = Schema.Struct({
  constraint_id: Schema.String,
  /** Where it stands now: `approved`, or `operator_review`. */
  status: Schema.String,
  note: Schema.String,
  /** How many running workers bit told of an approval. */
  workers_told: Schema.Int,
  replayed: Schema.Boolean,
});

export const JudgeConstraint = Tool.make("judge_constraint", {
  description: [
    "Judge one constraint a worker of this goal proposed: your inbox lists them under",
    '"Constraint proposals".',
    "",
    "  approve     — a behavioural rule — how the target behaves that a test must",
    "                respect — that its evidence shows. It is in force at once: every",
    "                agent working on its node or below is given it, and bit tells the",
    "                workers running there. A policy rule is refused: only the operator",
    "                approves one.",
    "  to_operator — a policy rule, and any rule you are not sure of. Any rule that",
    "                reduces what may be tested is policy, whatever kind its worker",
    "                called it. remark says why you send it on.",
    "  duplicate   — an approved constraint already says it: duplicate_of names that",
    "                one, and the operator is shown both side by side.",
    "",
    "Only a proposal of this goal that nobody has judged can be judged: another goal's,",
    "and one already judged, is refused as unknown. operation_id is yours: reuse it to",
    "retry safely.",
  ].join("\n"),
  parameters: JudgeConstraintArgs,
  success: JudgeConstraintOutcome,
  failure: ConstraintToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

const JUDGED_NOTES: Readonly<Record<string, string>> = {
  approved:
    "Approved. It is in force: every agent working on its node or below is given it.",
  rejected: "Rejected. It binds nobody.",
  operator_review:
    "Sent to the operator. It binds nobody until they approve it, and nothing waits on it.",
};

/** `judge_constraint`'s body, for a butler's credential. */
export const judgeConstraintFor = (
  stores: TargetStores["Service"],
  notices: Option.Option<ConstraintNotices["Service"]>,
  caller: CallerContext,
  input: Omit<typeof JudgeConstraintArgs.Type, "decision"> & {
    readonly decision: typeof JudgeConstraintArgs.Type.decision | "reject";
  },
  /** From `decide_constraint`, a butler's in YOLO mode (round yolo1). */
  inYolo = false,
) =>
  Effect.gen(function* () {
    if (caller._tag !== "butler")
      return yield* constraintRefused(
        "unauthorized",
        "judge_constraint is a planner round's butler's tool, and this credential is not a butler's; nothing was judged",
      );
    // Not offered in YOLO mode, where nothing goes to the operator (round yolo1).
    if (caller.yolo === true && !inYolo)
      return yield* constraintRefused(
        "unauthorized",
        "judge_constraint is not yours in this round: the goal is in YOLO mode, so you decide each constraint with decide_constraint. Nothing was judged",
      );
    const duplicateOf = blankOrNull(input.duplicate_of)
      ? null
      : (input.duplicate_of?.trim() ?? null);
    const remark =
      input.remark === undefined || input.remark.trim() === ""
        ? null
        : input.remark.trim();
    if (remark !== null && remark.length > MAX_CONSTRAINT_WHY_CHARS)
      return yield* constraintRefused(
        "invalid",
        `remark is ${String(remark.length)} characters and at most ${String(MAX_CONSTRAINT_WHY_CHARS)} fit; nothing was judged`,
      );
    const judged = yield* onStore(
      stores,
      caller.targetId,
      "judge_constraint",
      "nothing was judged",
      (store) =>
        store.judgeConstraint(
          {
            targetId: caller.targetId,
            callerScope: caller.callerScope,
            goalId: caller.goalId,
            roundId: caller.roundId,
            roundFence: caller.roundFence,
          },
          {
            operationId: input.operation_id,
            constraintId: input.constraint_id.trim(),
            decision: input.decision,
            duplicateOf,
            remark,
            ...(inYolo ? { inYolo } : {}),
          },
        ),
    );
    // After the commit, never inside it: telling a worker is harness work. A retry tells
    // nobody again — the store answers a change only for the write itself.
    const told =
      judged.change === undefined || Option.isNone(notices)
        ? 0
        : yield* notices.value.tell(caller.targetId, judged.change);
    return {
      constraint_id: judged.id,
      status: judged.status,
      note: `${inYolo && judged.status === "operator_review" ? "YOLO mode was turned off, so this is the operator's to decide again: " : ""}${JUDGED_NOTES[judged.status] ?? `It is ${judged.status} now.`}${judged.replayed ? " You judged it before; nothing was written again." : ""}`,
      workers_told: told,
      replayed: judged.replayed,
    };
  });

/* ── decide_constraint (round yolo1) ─────────────────────────────────────────── */

export const DecideConstraintArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and decides nothing twice.",
  }),
  constraint_id: Schema.NonEmptyString.annotate({
    description:
      "The proposal, by the constraint_id your inbox lists it under.",
  }),
  decision: Schema.Literals(["approve", "reject"]).annotate({
    description:
      "approve: the rule holds from now on for every agent on its node or below. reject: it binds nobody.",
  }),
  reason: Schema.NonEmptyString.annotate({
    description: `Why, in one or two sentences the operator reads later; at most ${String(MAX_CONSTRAINT_WHY_CHARS)} characters.`,
  }),
});

export const DecideConstraint = Tool.make("decide_constraint", {
  description: [
    "Decide one constraint a worker of this goal proposed: your inbox lists them under",
    '"Constraint proposals". This goal is in YOLO mode: nobody else decides it, a policy',
    "rule included, and the operator reads your decision later with its reason.",
    "",
    "  approve — a behavioural rule its evidence shows, or a policy rule that is needed:",
    "            without it the tests would break something, or go outside the goal. It",
    "            is in force at once, and bit tells the workers it reaches.",
    "  reject  — its evidence does not show it, an approved constraint already says it, or",
    "            it is a policy rule that only narrows what may be tested, with no harm",
    "            named.",
    "",
    "Decide every proposal of your inbox. operation_id is yours: reuse it to retry safely.",
  ].join("\n"),
  parameters: DecideConstraintArgs,
  success: JudgeConstraintOutcome,
  failure: ConstraintToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── read_constraints ────────────────────────────────────────────────────────── */

export const ReadConstraintsArgs = Schema.Struct({
  path: optionalNone(Schema.String, {
    description:
      "The node to read, by its path exactly as bit prints it. Omit it (or null) for every approved constraint of the target.",
  }),
});

export const ReadConstraintsOutcome = Schema.Struct({
  /** The node the path named, as the tree prints it; null when no path was given. */
  path: Schema.NullOr(Schema.String),
  /** How many constraints hold on the node: on it, above it and on the whole target. */
  applying_count: Schema.Int,
  /**
   * Those constraints by node, as lines: the node, then each rule as
   * `- [id · kind] rule`. With no path: every approved constraint.
   */
  applying: Schema.Array(Schema.String),
  /** How many sit on nodes strictly below the node; 0 with no path. */
  below_count: Schema.Int,
  /** The same lines for the constraints below it. */
  below: Schema.Array(Schema.String),
});

export const ReadConstraints = Tool.make("read_constraints", {
  description: [
    "The approved constraints of this target: rules about how it may be tested, each",
    "holding on one node of the surface tree and everything under it.",
    "",
    "With path: applying lists the constraints that hold on that node — on it, on the",
    "nodes above it and on the whole target — and below lists those on nodes under it,",
    "which hold only there. With no path: every approved constraint, under applying.",
    "",
    "Each line is '- [constraint id · kind] rule' under the node it sits on. A proposal",
    "nobody has approved is not listed: it binds nobody. A path that names no node is",
    "refused with the nearest paths that exist. Read-only.",
  ].join("\n"),
  parameters: ReadConstraintsArgs,
  success: ReadConstraintsOutcome,
  failure: ConstraintToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** `read_constraints`' handler, the same for every role that has it. */
export const readConstraintsHandler = (stores: TargetStores["Service"]) =>
  Effect.fn("read_constraints")(function* (
    input: typeof ReadConstraintsArgs.Type,
  ) {
    const caller = yield* McpInvocation;
    switch (caller._tag) {
      case "attempt":
      case "round":
      case "challenger":
      case "butler":
      case "goal":
        break;
      default:
        return yield* constraintRefused(
          "unauthorized",
          "read_constraints is a worker's, a planner stage's and the goal agent's, and this credential is none of those; nothing was read",
        );
    }
    const path = blankOrNull(input.path) ? undefined : input.path;
    const read = yield* onStore(
      stores,
      caller.targetId,
      "read_constraints",
      "Nothing was read.",
      (store) => store.readConstraints(caller.targetId, path),
    );
    return {
      path: read.node,
      applying_count: read.applying.length,
      applying: [...constraintLines(read.applying)],
      below_count: read.below.length,
      below: [...constraintLines(read.below)],
    };
  });
