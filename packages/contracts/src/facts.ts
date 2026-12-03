/**
 * A target's facts (findings loop F2): a few sentences about a target that every agent
 * working it is told, in a locked block of its system prompt.
 *
 * - **Only the operator writes a fact** (surface tree ST3b-2): approved on save, and it can
 *   be edited and retired. No agent saves one: `register_fact` is gone, and with it the
 *   pending list, the approval and the decline. A fact an agent saved and the operator
 *   approved before that stays approved, and keeps who saved it and why.
 * - **Facts are revisioned per target.** Every write, edit and retire moves the target's
 *   revision by one. A worker attempt is stamped with
 *   the revision it started under and keeps that set for its whole life, a resume included;
 *   a planner round gets the current set when its prompt is built. A goal-agent session's
 *   system prompt holds the set current when it was first opened, and a changed set goes to
 *   it ahead of its next message (F2 fix 1): the one place facts travel in a message.
 *
 * Credentials are ordinary facts: nothing here masks anything. Scope is in the prose; there
 * is no applies-to field.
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
  "New planner rounds, goal-agent turns and workers get it from now on. Workers already running keep the facts they started with.";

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

/** One approved fact as the Facts page shows it. */
export const FactView = Schema.Struct({
  id: Schema.String,
  /** What agents are told. */
  body: Schema.String,
  /** Who saved it: the operator (`null`) or an agent. */
  agent: Schema.NullOr(FactAgentView),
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

/** A target's facts: the approved set, newest first. */
export const FactsView = Schema.Struct({
  targetId: Schema.String,
  /** The target's facts revision: moved by every write, edit and retire. */
  revision: Schema.Int,
  approved: Schema.Array(FactView),
});
export type FactsView = typeof FactsView.Type;

/** The operator writes a fact: approved on save. */
export const FactDraft = Schema.Struct({ body: FactBody });
export type FactDraft = typeof FactDraft.Type;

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

/** The fact is not in the state the move needs (an edit of a fact that is not approved). */
export class FactMoveRefused extends Schema.TaggedError<FactMoveRefused>()(
  "FactMoveRefused",
  { factId: Schema.String, detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}
