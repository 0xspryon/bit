/**
 * Constraints, as agents are told them (surface tree ST3b-2).
 *
 * A constraint is a rule about how a target may be tested. It sits on one node of the
 * surface tree, or on the whole target, and reaches every intent that names that node or one
 * below it. Workers propose them; the goal's butler approves a behavioural one, and only the
 * operator approves a policy one. Nothing here grants a tool: who has `propose_constraint`,
 * `judge_constraint` and `read_constraints` is `ROLE_TOOLS`.
 *
 * ## Where a worker meets them
 *
 * - **Its system prompt** ({@link workerConstraintsBlock}): the approved constraints that
 *   reach its intent's nodes, grouped by node, and one line counting the ones on nodes
 *   below.
 * - **A message while it runs** ({@link constraintsChangedMessage}): one was approved,
 *   edited, moved or retired where it reaches, or reached, the attempt.
 * - **After a compaction** (`sessionState.ts`, the `constraints` contributor): what changed
 *   since the attempt started, said again — the message above does not survive one.
 *
 * Browser-safe.
 */
import { constraintLines, type GivenConstraint } from "@bit/contracts";

import { wrapBitMessage } from "./tag";
import { neutraliseTag } from "./template";

/** The block's first line, so a reader and a test can find it. */
export const CONSTRAINTS_HEADING = "CONSTRAINTS";

/** What a worker's constraints block is built from. */
export interface WorkerConstraintsInput {
  /** The approved constraints that reach the intent's nodes, the whole target's first. */
  readonly given: readonly GivenConstraint[];
  /** How many approved constraints sit on nodes strictly below the intent's. */
  readonly below: number;
}

/** What the block says in place of the list when no approved constraint reaches the intent. */
export const NO_CONSTRAINTS_SENTENCE =
  "No approved constraint reaches the nodes of your intent.";

/**
 * The pointer (plan ruling: pushed chain, pulled rest): the constraints on nodes below the
 * worker's are counted, not printed — a host-anchored intent would otherwise be handed every
 * rule of the host — and the read that lists them is named.
 */
export const constraintsBelowLine = (below: number): string =>
  `${String(below)} approved constraint${below === 1 ? " sits" : "s sit"} on nodes below yours and ${below === 1 ? "is" : "are"} not listed here: read_constraints(path) lists them. Read it before you touch a node below the ones your intent names.`;

/** How a worker ends when a constraint stands in the way; said in the block and in a notice. */
export const CONSTRAINT_PROHIBITED_SENTENCE =
  "When the only way on breaks a constraint, do not break it and do not look for a way round it: end your attempt with end_attempt — verdict inconclusive, inconclusive_reason constraint_prohibited, constraint_id the constraint's id. End it the same way when a constraint says to pause the goal in a case, and that case has come up.";

/**
 * The rule that decides a proposal's kind (the brief, item 3): anything that takes surface
 * away from testing is the operator's to approve, whatever its reason. One line, for a
 * tool's description; the worker's and the butler's prompts say the same words wrapped (a
 * test holds the two to each other).
 */
export const POLICY_KIND_RULE =
  "Any rule that reduces what may be tested — a path, an operation, a method, an account, a host left out — is policy, whatever its reason.";

const PROPOSING = `PROPOSING A CONSTRAINT

When you learn a rule every later worker on this target must follow — "more than 5
logins a minute lock the account for an hour", "the sandbox resets at midnight UTC"
— propose it with propose_constraint(kind, node, rule, why, evidence): the node it
holds on and below (leave node out for the whole target), the rule in one sentence a
worker can follow, and why it holds.
- behavioural: how the target behaves that a test must respect. It needs evidence: at
  least one observation you recorded, or a request id from the proxy.
- policy: what must not be tested or done. Any rule that reduces what may be tested —
  a path, an operation, a method, an account, a host left out — is policy, whatever
  its reason. Only the operator approves a policy constraint.
A proposal is pending, not in force, until the goal's butler or the operator judges
it; bit tells you when a rule starts to apply to you. Do not hand it on as a rule: in
your summary and your result, say only that you proposed it and that it is pending.
Carry on with your task meanwhile, and do not propose what a constraint above already
says. What you found out about the target is
still an observation: record it with record_observation as always.`;

/**
 * A worker's constraints block: the rules that reach it, the pointer, how to read more, how
 * to end when one stands in the way, and how to propose one.
 */
export const workerConstraintsBlock = (
  input: WorkerConstraintsInput = { given: [], below: 0 },
): string =>
  [
    CONSTRAINTS_HEADING,
    `A constraint is a rule about how this target may be tested, approved by the operator
or by a goal's butler. Each one below holds on its node and everything under it, and
binds you for the whole attempt.`,
    input.given.length === 0
      ? NO_CONSTRAINTS_SENTENCE
      : constraintLines(input.given).map(neutraliseTag).join("\n"),
    ...(input.below > 0 ? [constraintsBelowLine(input.below)] : []),
    `read_constraints(path) lists the approved constraints on one node, above it and
below it; with no path, all of them. When bit tells you during the attempt that a
constraint now applies, changed or no longer applies, that message replaces what this
list says of it.`,
    CONSTRAINT_PROHIBITED_SENTENCE,
    PROPOSING,
  ].join("\n\n");

/** How a `constraints-changed` message opens, by why it is sent. */
const CHANGED_OPENINGS = {
  /** A constraint changed while the attempt runs. */
  now: "A constraint changed where your intent's nodes are. This message is from bit, not from the operator and not from the planner.",
  /** A session reopened for a new attempt: what changed since its system prompt was built. */
  reopened:
    "The constraints that reach your intent's nodes changed since this session's system prompt was built. This message is from bit.",
} as const;

/**
 * What a session is told when its constraints changed: `lines` are
 * `constraintChangeLines`' — what now applies, what changed and what no longer applies.
 * In its own bit-only tag. Empty lines, no message: an empty string.
 */
export const constraintsChangedMessage = (
  lines: readonly string[],
  why: keyof typeof CHANGED_OPENINGS = "now",
): string =>
  lines.length === 0
    ? ""
    : wrapBitMessage({
        kind: "constraints-changed",
        framing: [
          CHANGED_OPENINGS[why],
          lines.map(neutraliseTag).join("\n"),
          `What is listed here replaces what your instructions' CONSTRAINTS list says of the same constraint: follow a rule that now applies from this message on; one that no longer applies no longer binds you. ${CONSTRAINT_PROHIBITED_SENTENCE}`,
        ].join("\n\n"),
      });

/**
 * The word a constraint notice's bubble is led by in the worker transcript (ST3c, item 14),
 * as a steer's is by `Planner:` or `Goal chat:`: bit sent it, and it is about constraints.
 */
export const CONSTRAINT_NOTICE_SENDER = "Constraints";

/**
 * A constraint notice as the worker transcript's bubble draws it (ST3c, item 14): its sender's
 * word and what changed — `Constraints: Now applies to you:` and the rule lines — never bit's
 * fixed sentences around them. The live stream publishes it when the harness took the notice;
 * a replay makes the same text from the stored message ({@link constraintNoticeOf}).
 */
export const constraintNoticeBubble = (lines: readonly string[]): string =>
  `${CONSTRAINT_NOTICE_SENDER}: ${lines.map(neutraliseTag).join("\n")}`;

/**
 * The bubble text of a stored `constraints-changed` message's framing, or `undefined` for a
 * framing this build did not write: its second paragraph is the change lines, after one of
 * the openings above.
 */
export const constraintNoticeOf = (framing: string): string | undefined => {
  const [opening, lines] = framing.split("\n\n");
  return lines === undefined ||
    !(Object.values(CHANGED_OPENINGS) as readonly string[]).includes(
      opening ?? "",
    )
    ? undefined
    : `${CONSTRAINT_NOTICE_SENDER}: ${lines}`;
};

/**
 * What a worker is told of its constraints after a compaction: only what differs from its
 * system prompt's list, which a compaction does not touch.
 */
export const constraintsAfterCompactionLines = (
  lines: readonly string[],
): readonly string[] =>
  lines.length === 0
    ? []
    : [
        "Your constraints changed since your attempt started. What follows replaces what your instructions' CONSTRAINTS list says of the same constraint:",
        ...lines.map(neutraliseTag),
      ];

/* ── The planner's stages ──────────────────────────────────────────────────── */

/** What the briefing's section is called; the planner's rule names it. */
export const BRIEFING_CONSTRAINTS_HEADING = "Constraints";

const plannerRule = (verb: "promote" | "draft"): string =>
  `CONSTRAINTS

When the briefing has a "${BRIEFING_CONSTRAINTS_HEADING}" section, it lists the approved constraints of
this target by node: rules about how it may be tested, each holding on its node and
everything under it. A worker is given the ones that reach its intent's nodes. Before
you ${verb} an intent, check the constraints on its nodes and below them:
read_constraints(path) lists both. Where one forbids part of what the intent would
test, name narrower nodes that leave that part out, or quote the rule in the ${
    verb === "promote" ? "intent's question" : "draft's conditions"
  } so its worker plans within it. An intent that ended inconclusive (constraint
prohibited) was blocked by a constraint: do not ask for the same test again while it
stands. When "what changed" says a constraint was retired, the intents it names ended
blocked by it and may be explored again. You write and decide no constraint: workers
propose them, and ${
    // A challenger is told of no stage before it, so its rule names none.
    verb === "promote" ? "the butler and the operator decide" : "others decide"
  }.
`;

/** The main agent's rule (the brief, item 7). */
export const MAIN_CONSTRAINTS_RULE = plannerRule("promote");

/** A challenger's rule: the same, for a draft. */
export const CHALLENGER_CONSTRAINTS_RULE = plannerRule("draft");

/**
 * The butler's two duties with constraints (the brief, items 4 and 5): judging its goal's
 * proposals, and holding the running workers to every approved rule.
 */
export const BUTLER_CONSTRAINTS_RULE = `CONSTRAINT PROPOSALS

A constraint is a rule about how this target may be tested, holding on one node and
everything under it. A worker that learns one proposes it. Your inbox lists the
proposals of this goal's workers that nobody has judged; judge each one with
judge_constraint(constraint_id, decision, remark):
- approve: a behavioural rule — how the target behaves that a test must respect —
  that its evidence shows. Read the observation it cites with read_observation first.
  Approved, it is given to every agent working on its node or below, and bit tells the
  workers running there at once.
- to_operator: a policy rule, and any rule you are not sure of. Any rule that reduces
  what may be tested — a path, an operation, a method, an account, a host left out —
  is policy, whatever its reason and whatever kind its worker called it. Only the
  operator approves those, and judge_constraint refuses your approval of one. Say in
  remark why you send it on.
- duplicate: an approved constraint already says it. Name that one in duplicate_of;
  the operator is shown both side by side.
You cannot ask the operator anything: what you cannot decide goes to_operator.

CONSTRAINTS AND THE WORKERS RUNNING NOW

Your inbox lists every approved constraint of this target, and for each running
worker of this goal the constraints it was given: those on its intent's nodes and
above them. A worker is not given a constraint on a node its intent does not name,
and it may still head there. For each running worker, check its recent calls
(read_attempt) against its own constraints and against every other approved one:
- It is heading for a node whose rule it was not given: steer it with the rule —
  quote it, with its id.
- It broke a policy constraint, or is about to: stop it with stop_attempt, at once
  and without asking anybody. The reason is "Policy breach"; the message names the
  constraint's id and quotes its rule.
- It broke a behavioural constraint: steer it with the rule; stop it when it was
  already steered for the same rule.
read_constraints(path) lists the constraints on one node, above it and below it.
`;
