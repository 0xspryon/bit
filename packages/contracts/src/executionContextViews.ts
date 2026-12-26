/**
 * What the browser reads of execution contexts (round contexts3): the services and file
 * servers behind a target's hosts, as the Surface graph, its panel and an observation's page
 * show them, and the operator's one act on them, a withdrawal.
 *
 * **The state is worked out on the server, by `contextStateOf` alone.** A context is the
 * target's, like the tree; what is said of it is a reader's. With a goal, only the
 * observations that goal may read are in a view (its own and those of the goals it reads),
 * and the state is theirs. A context, or a way in, that none of them speaks of has a null
 * status: "unproven" would say that a proof was taken back, and none was.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import {
  CONTEXT_STATUSES,
  ConnectionShows,
  ExecutionContextKind,
} from "./executionContext";
import { TriageDecider } from "./triage";

export const ContextStatusWord = Schema.Literals(CONTEXT_STATUSES);
export const ContextImpactWord = Schema.Literals([
  "demonstrated",
  "disputed",
  "unknown",
]);

/** Where a way in starts, or what a context is seen from. */
export const ContextOriginView = Schema.Union([
  /** A node of the surface tree, by its path. */
  Schema.Struct({ path: Schema.String }),
  /** Another context, by its id. */
  Schema.Struct({ contextId: Schema.String }),
]);
export type ContextOriginView = typeof ContextOriginView.Type;

/**
 * One observation's part in one way in. An observation may record more than one thing
 * reached there; it is listed once, with the strongest it showed, and taken back whole.
 */
export const WayInObservationView = Schema.Struct({
  observationId: Schema.String,
  /** Its number on the target, `#13`. */
  sequence: Schema.Int,
  claim: Schema.String,
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  recordedAt: Schema.Finite,
  shows: ConnectionShows,
  /** True while a positive waits for its check. It counts meanwhile. */
  waiting: Schema.Boolean,
  /** Set once its triage dismissed it: it no longer counts. Untrusted text. */
  dismissed: Schema.NullOr(
    Schema.Struct({
      decidedBy: Schema.NullOr(TriageDecider),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
  /** Set once the operator took its part back: it no longer counts here. */
  withdrawn: Schema.NullOr(
    Schema.Struct({ at: Schema.Finite, reason: Schema.String }),
  ),
});
export type WayInObservationView = typeof WayInObservationView.Type;

/** One way in to a context. */
export const WayInView = Schema.Struct({
  relationshipId: Schema.String,
  from: ContextOriginView,
  /** Null when none of the reader's observations speaks of this way in. */
  status: Schema.NullOr(ContextStatusWord),
  /** The reader's observations of it, newest first. */
  observations: Schema.Array(WayInObservationView),
});
export type WayInView = typeof WayInView.Type;

/** One context as one reader sees it. */
export const SurfaceContextView = Schema.Struct({
  contextId: Schema.String,
  kind: ExecutionContextKind,
  /** An agent's words. */
  name: Schema.String,
  /** `host:port`, or null when it is not known. A file server never has one. */
  address: Schema.NullOr(Schema.String),
  /** What it is reached through: a host of the tree, or another context. */
  behind: ContextOriginView,
  /** Null when none of the reader's observations speaks of it: another goal recorded it. */
  status: Schema.NullOr(ContextStatusWord),
  impact: Schema.NullOr(ContextImpactWord),
  /** What was reached there, by the reader's observations that still count, oldest first. */
  reached: Schema.Array(Schema.String),
  /** Oldest first, so a new one never moves the others. */
  waysIn: Schema.Array(WayInView),
});
export type SurfaceContextView = typeof SurfaceContextView.Type;

/** A target's contexts, oldest first, as one goal reads them or for the whole target. */
export const SurfaceContextsView = Schema.Struct({
  /** The goal they were read for; null for the whole target. */
  goalId: Schema.NullOr(Schema.String),
  contexts: Schema.Array(SurfaceContextView),
});
export type SurfaceContextsView = typeof SurfaceContextsView.Type;

/** What one observation connects, as its own page says it, in the order it recorded them. */
export const ObservationConnectionView = Schema.Struct({
  contextId: Schema.String,
  /** The context's name. An agent's words. */
  name: Schema.String,
  shows: ConnectionShows,
  resource: Schema.NullOr(Schema.String),
  /** Its way in: a node by its path, or the service in front by its name. */
  through: Schema.Union([
    Schema.Struct({ path: Schema.String }),
    Schema.Struct({ contextId: Schema.String, name: Schema.String }),
  ]),
  /** The operator's reason, once this part was taken back. */
  withdrawnReason: Schema.NullOr(Schema.String),
});
export type ObservationConnectionView = typeof ObservationConnectionView.Type;

/** The operator takes one observation's part in one way in back, with a reason. */
export const ConnectionWithdrawal = Schema.Struct({
  relationshipId: Schema.String,
  observationId: Schema.String,
  /** Kept in the history. A blank one is refused. */
  reason: Schema.String,
});
export type ConnectionWithdrawal = typeof ConnectionWithdrawal.Type;

/** What was taken back: the pages read their own views again. */
export const ConnectionWithdrawn = Schema.Struct({
  contextId: Schema.String,
  withdrawnAt: Schema.Finite,
});
export type ConnectionWithdrawn = typeof ConnectionWithdrawn.Type;

/** A withdrawal that changed nothing; `detail` is the sentence the operator reads. */
export class ConnectionWithdrawRefused extends Schema.TaggedError<ConnectionWithdrawRefused>()(
  "ConnectionWithdrawRefused",
  { detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The live feed's headline for a withdrawal. A new connection comes with its observation's
 * own frame and a dismissal with its triage's; only this act has none of them.
 */
export const CONNECTION_WITHDRAWN_HEADLINE = "Connection withdrawn";
