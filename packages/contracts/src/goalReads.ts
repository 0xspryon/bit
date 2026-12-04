/**
 * Goal links (surface tree ST4, F8's link part): goal B **reads** goal A — A's observations
 * reach B's planner stages, goal agent and workers at the same level as B's own, each naming
 * its goal. One-way (A does not read B), direct (what A reads is not followed), on one
 * target, and read-only: B ends, steers and edits nothing of A's. Only the operator links
 * or unlinks, and a change takes effect at the next read; nothing is steered.
 *
 * Superseding crosses a link and is judged per reader (operator decision 2026-12-04): B's
 * observation may supersede A's on the same node for B and any goal reading B, while A,
 * which does not read B, still sees its own as current.
 *
 * Browser-safe.
 */
import { Schema } from "effect";

import { GoalStatus } from "./goal";

/** One goal as the Reads from list names it. */
export const GoalLinkView = Schema.Struct({
  goalId: Schema.String,
  title: Schema.String,
  status: GoalStatus,
});
export type GoalLinkView = typeof GoalLinkView.Type;

/** What one goal reads, what reads it, and the target's other goals it could read. */
export const GoalReadsView = Schema.Struct({
  goalId: Schema.String,
  /** The goals whose observations this one reads, oldest link first. */
  readsFrom: Schema.Array(GoalLinkView),
  /** The goals that read this one's: shown, never changed from here. */
  readBy: Schema.Array(GoalLinkView),
  /** The target's other goals this one does not read yet, newest first. */
  others: Schema.Array(GoalLinkView),
});
export type GoalReadsView = typeof GoalReadsView.Type;

/** Link one goal to read another's observations. */
export const GoalLinkDraft = Schema.Struct({ sourceGoalId: Schema.String });
export type GoalLinkDraft = typeof GoalLinkDraft.Type;

/**
 * A link that cannot be made or removed, and nothing changed: a goal to itself (`self`), a
 * goal that is not one of this target's (`other_target`), a link that exists already
 * (`duplicate`), an unlink of one that does not (`not_linked`), or a link for a goal that
 * has ended (`reader_ended`, ST4 fix 1).
 */
export class GoalLinkRefused extends Schema.TaggedError<GoalLinkRefused>()(
  "GoalLinkRefused",
  {
    reason: Schema.Literals([
      "self",
      "other_target",
      "duplicate",
      "not_linked",
      "reader_ended",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}
