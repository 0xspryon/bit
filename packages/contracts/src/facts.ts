/**
 * A target's facts (findings loop F2): a few sentences about a target that every agent
 * working it is told, in a locked block of its system prompt.
 *
 * - **A fact is the operator's word**: approved on save, and only the operator edits and
 *   retires it. They write it on the Facts page, or say it in a goal chat, where the goal
 *   agent saves it for them (`save_fact`, round savepause1) and it keeps their words and the
 *   chat ({@link SavedFromChat}). No agent saves one of its own (surface tree ST3b-2:
 *   `register_fact` is gone, and with it the pending list, the approval and the decline). A
 *   fact an agent saved and the operator approved before that stays approved, and keeps who
 *   saved it and why.
 * - **Facts sit on nodes** (surface tree ST4), as constraints do: on one node of the surface
 *   tree, or on the whole target (`nodePath: null`). A fact reaches every intent that names
 *   its node or a node below it — never one above it, and never a sibling. A worker is given
 *   the facts that reach its intent; planner stages are given all of them, by node; the goal
 *   agent all but those on a host the target's scope rules out.
 * - **Facts are revisioned per target.** Every write, edit, move and retire moves the
 *   target's revision by one, and so do a check's contradiction and the operator's *Keep as
 *   is*. A worker attempt is stamped with the revision its system prompt was built at; a
 *   change while it runs where the fact reaches is told to it in a message, as a constraint's
 *   is. A planner round gets the current set when its prompt is built. A goal-agent session's
 *   system prompt holds the set current when it was first opened, and a changed set goes to
 *   it ahead of its next message (F2 fix 1).
 * - **The contradicted mark** (ST4): an attempt on a `fact_check` intent that names the fact
 *   and ends *not confirmed* marks it contradicted, with that attempt and its reason. Agents
 *   are told the mark with the fact. Only the operator clears it: by editing the fact, or by
 *   *Keep as is*. A later check that agrees does not.
 *
 * Credentials are ordinary facts: nothing here masks anything.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/** The longest fact: a few sentences, never a document. */
export const MAX_FACT_CHARS = 2000;

/**
 * What the operator is told wherever a change reaches agents: edit, retire, write.
 * One sentence pair, the same everywhere (operator, 2026-11-30).
 */
export const FACT_PROPAGATION_COPY =
  "New planner rounds, goal-agent turns and workers get it from now on. Workers running where it reaches are told at once.";

/**
 * The roles that could save a fact while agents saved them: what an approved fact from then
 * names as its author.
 */
export const FACT_AGENT_ROLES = [
  "goal",
  "main",
  "worker",
  "challenger",
] as const;
export const FactAgentRole = Schema.Literals(FACT_AGENT_ROLES);
export type FactAgentRole = typeof FactAgentRole.Type;

/** A fact's text: trimmed, not empty, at most {@link MAX_FACT_CHARS}. */
export const FactBody = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_FACT_CHARS),
);

/**
 * Where a fact or a constraint the operator did not write on its page came from: the goal
 * agent saved it on their word, from their message (round savepause1).
 */
export const SavedFromChat = Schema.Struct({
  goalId: Schema.String,
  goalTitle: Schema.NullOr(Schema.String),
  /** The goal chat it was said in. */
  goalSessionId: Schema.String,
  /** The operator's own words that asked for it, as the goal agent copied them. */
  words: Schema.String,
});
export type SavedFromChat = typeof SavedFromChat.Type;

/** The agent that saved a fact, as the page names it. Null fields were not recorded. */
export const FactAgentView = Schema.Struct({
  role: FactAgentRole,
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  intentId: Schema.NullOr(Schema.String),
  intentQuestion: Schema.NullOr(Schema.String),
  attemptId: Schema.NullOr(Schema.String),
  /** The attempt's number within its intent, from 1. */
  attemptNumber: Schema.NullOr(Schema.Int),
  /** Its place in the intent's worker chain, from 1; null outside a chain. */
  workerNumber: Schema.NullOr(Schema.Int),
  /** Whether that attempt is still running; null for an agent that is not a worker. */
  attemptRunning: Schema.NullOr(Schema.Boolean),
  /** The harness instance the agent ran on, as the operator named it. */
  harness: Schema.NullOr(Schema.String),
  /** The harness session that saved it. */
  harnessSessionId: Schema.NullOr(Schema.String),
});
export type FactAgentView = typeof FactAgentView.Type;

/**
 * A check that contradicted a fact (surface tree ST4): the attempt of the `fact_check`
 * intent that ended *not confirmed*, with its one-line reason. Null fields were not recorded.
 */
export const FactContradiction = Schema.Struct({
  attemptId: Schema.String,
  intentId: Schema.NullOr(Schema.String),
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  /** The worker's reason for its end, in one line. */
  reason: Schema.String,
  at: Schema.Finite,
});
export type FactContradiction = typeof FactContradiction.Type;

/** One approved fact as the Facts page shows it. */
export const FactView = Schema.Struct({
  id: Schema.String,
  /** What agents are told. */
  body: Schema.String,
  /** The node it holds on, by path as the tree stands; null for the whole target. */
  nodePath: Schema.NullOr(Schema.String),
  /** The check that contradicted it, until the operator edits it or keeps it as it is. */
  contradicted: Schema.NullOr(FactContradiction),
  /** Who saved it: the operator (`null`) or an agent. */
  agent: Schema.NullOr(FactAgentView),
  /** Set when the goal agent saved it from the operator's message; else absent. */
  fromChat: Schema.optionalKey(SavedFromChat),
  /** The agent's reason for saving it. */
  why: Schema.NullOr(Schema.String),
  /**
   * The observation the agent named as its source, with the goal and intent it was recorded
   * under so the page can link to it. Kept after approval: a fact that is later doubted is
   * traced back to what showed it.
   */
  source: Schema.NullOr(
    Schema.Struct({
      observationId: Schema.String,
      goalId: Schema.String,
      intentId: Schema.String,
    }),
  ),
  createdAt: Schema.Finite,
  /** When it was approved (an operator's own fact: when it was written). */
  approvedAt: Schema.NullOr(Schema.Finite),
  /** Approved with the operator's wording rather than the agent's. */
  approvedWithEdits: Schema.Boolean,
  /** When an approved fact's text was last changed, if it was. */
  editedAt: Schema.NullOr(Schema.Finite),
});
export type FactView = typeof FactView.Type;

/** The approved facts of one node, newest first. */
export const FactGroup = Schema.Struct({
  /** The node's path; null for the whole target, which is the first group. */
  nodePath: Schema.NullOr(Schema.String),
  facts: Schema.Array(FactView),
});
export type FactGroup = typeof FactGroup.Type;

/** A target's facts: the approved set, by node in tree order, the whole target first. */
export const FactsView = Schema.Struct({
  targetId: Schema.String,
  /** The target's facts revision: moved by every change to what agents are given. */
  revision: Schema.Int,
  approved: Schema.Array(FactGroup),
  /** Every node path of the target, in tree order: what the node field completes from. */
  nodePaths: Schema.Array(Schema.String),
});
export type FactsView = typeof FactsView.Type;

/**
 * The operator writes a fact: approved on save, on a node or (no path, or a blank one) on the
 * whole target.
 */
export const FactDraft = Schema.Struct({
  body: FactBody,
  nodePath: Schema.optional(Schema.NullOr(Schema.String)),
});
export type FactDraft = typeof FactDraft.Type;

/**
 * The mark a decision answers (surface tree ST4 fix 1, RV-L1): the attempt of the check whose
 * mark the operator read on the page, or null when the fact showed none. A newer mark than
 * that one refuses the decision, so the operator never clears a mark they have not read.
 */
const AnswersMark = Schema.NullOr(Schema.String);

/** Changes an approved fact's text. It stays where it is; a check's mark is cleared. */
export const FactEdit = Schema.Struct({
  body: FactBody,
  answersMark: AnswersMark,
});
export type FactEdit = typeof FactEdit.Type;

/** *Keep as is*: the mark it answers, which must be the fact's mark now. */
export const FactKeep = Schema.Struct({ answersMark: Schema.String });
export type FactKeep = typeof FactKeep.Type;

/** Moves an approved fact to another node, or to the whole target. */
export const FactMove = Schema.Struct({
  nodePath: Schema.NullOr(Schema.String),
});
export type FactMove = typeof FactMove.Type;

/** No fact of this id is on the page: it does not exist or was retired. */
export class FactNotFound extends Schema.TaggedError<FactNotFound>()(
  "FactNotFound",
  { factId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The move could not be made: the fact is not in the state it needs (an edit of a fact that is
 * not approved, *Keep as is* on one no check contradicted), or the node path names no node
 * (`nearest` then lists the closest that exist).
 */
export class FactMoveRefused extends Schema.TaggedError<FactMoveRefused>()(
  "FactMoveRefused",
  {
    factId: Schema.String,
    detail: Schema.String,
    nearest: Schema.optionalKey(Schema.Array(Schema.String)),
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/* ── What agents read ──────────────────────────────────────────────────────── */

/** One approved fact as an agent is given it. */
export interface GivenFact {
  readonly id: string;
  readonly body: string;
  /** The node it sits on; null for the whole target. */
  readonly nodePath: string | null;
  /** The check that contradicted it and its reason; null when none did (or it was cleared). */
  readonly contradicted: {
    readonly attemptId: string;
    readonly reason: string;
  } | null;
}

/**
 * How much of a mark's reason an agent is given (ST4 fix 1, review 1 ruling 3). A worker writes
 * its end reason freely, and the mark rides on the fact into every prompt and notice that fact
 * reaches; past this many characters it is cut at a word, and says so. The Facts page shows it
 * whole.
 */
export const MARK_REASON_CAP = 300;

/** A mark's reason on one line, cut near {@link MARK_REASON_CAP} at a word boundary. */
export const markReasonForAgents = (reason: string): string => {
  const line = reason.replace(/\s+/gu, " ").trim();
  if (line.length <= MARK_REASON_CAP) return line;
  const head = line.slice(0, MARK_REASON_CAP);
  const lastSpace = head.lastIndexOf(" ");
  const cut = (
    lastSpace > MARK_REASON_CAP / 2 ? head.slice(0, lastSpace) : head
  ).replace(/[\s.,;:]+$/u, "");
  return `${cut}… (reason cut; the operator sees it whole).`;
};

/** What a contradicted fact's mark says to an agent, after the fact. */
export const contradictedLine = (contradicted: {
  readonly attemptId: string;
  readonly reason: string;
}): string =>
  `Contradicted by a check (attempt ${contradicted.attemptId}): ${markReasonForAgents(contradicted.reason)} The operator has not decided yet: until they do, do not rely on this fact where the check disagrees with it.`;

/** One fact as lines: `- [id] body`, its later lines indented, then its mark. */
const factEntry = (fact: GivenFact): readonly string[] => {
  const [first = "", ...rest] = fact.body.trim().split("\n");
  return [
    `- [${fact.id}] ${first}`,
    ...rest.map((line) => `  ${line}`),
    ...(fact.contradicted === null
      ? []
      : [`  ${contradictedLine(fact.contradicted)}`]),
  ];
};

/**
 * Facts grouped by node, one group per node in the order given, as lines: the node, then each
 * of its facts with its id and, when a check contradicted it, the mark. What a worker's
 * prompt, a planner's, the goal agent's and `read_facts` all print, so a fact reads the same
 * wherever an agent meets it.
 */
export const factLines = (facts: readonly GivenFact[]): readonly string[] => {
  const groups = new Map<string | null, GivenFact[]>();
  for (const each of facts) {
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
    for (const each of list) lines.push(...factEntry(each));
  }
  return lines;
};

/** Whether two tellings of one fact say the same to an agent. */
const sameFact = (a: GivenFact, b: GivenFact): boolean =>
  a.body === b.body &&
  a.nodePath === b.nodePath &&
  (a.contradicted === null) === (b.contradicted === null) &&
  (a.contradicted === null ||
    (a.contradicted.attemptId === b.contradicted?.attemptId &&
      a.contradicted.reason === b.contradicted.reason));

/**
 * What changed between the facts a session was given and those that reach it now, as lines;
 * empty when nothing did — the facts' twin of `constraintChangeLines`. A fact that is new or
 * reads differently (its words, its node or its mark) is printed whole; one that no longer
 * reaches the session is named as no longer applying.
 */
export const factChangeLines = (
  given: readonly GivenFact[],
  now: readonly GivenFact[],
): readonly string[] => {
  const before = new Map(given.map((each) => [each.id, each]));
  const after = new Map(now.map((each) => [each.id, each]));
  const added = now.filter((each) => !before.has(each.id));
  const changed = now.filter((each) => {
    const was = before.get(each.id);
    return was !== undefined && !sameFact(was, each);
  });
  const gone = given.filter((each) => !after.has(each.id));
  return [
    ...(added.length === 0 ? [] : ["Now applies to you:", ...factLines(added)]),
    ...(changed.length === 0
      ? []
      : ["Changed, and now reads:", ...factLines(changed)]),
    ...(gone.length === 0
      ? []
      : [
          "No longer applies to you:",
          ...gone.map(
            (each) =>
              `- [${each.id}] ${each.body.replace(/\s+/gu, " ").trim()}`,
          ),
        ]),
  ];
};
