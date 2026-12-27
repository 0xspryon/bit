/**
 * What the browser reads of execution contexts (round contexts3): the services and file
 * servers behind a target's hosts, as the Surface graph, its panel and an observation's page
 * show them, what agents may do with each (round contexts4), and the operator's two acts on
 * them: a withdrawal, and an option.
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
import {
  HeldPermission,
  PermissionReason,
  RecordedOption,
  ServiceOption,
} from "./servicePermission";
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

/** Who set an option: the operator on a page, or the goal agent on their word in a chat. */
export const OptionSetter = Schema.Union([
  Schema.Struct({ by: Schema.Literal("operator") }),
  Schema.Struct({
    by: Schema.Literal("goal_agent"),
    goalId: Schema.String,
    goalSessionId: Schema.String,
    /** The operator's words that asked for it, as the goal agent quoted them. */
    words: Schema.String,
  }),
]);
export type OptionSetter = typeof OptionSetter.Type;

/** One option as it was set. Append-only: the newest one holds. */
export const OptionSetView = Schema.Struct({
  /** Null: it went back to following the target. */
  option: Schema.NullOr(RecordedOption),
  setBy: OptionSetter,
  setAt: Schema.Finite,
});
export type OptionSetView = typeof OptionSetView.Type;

/** What agents may do with one context: what holds and why, by `servicePermissionOf`. */
export const ContextPermissionView = Schema.Struct({
  /** Its own option, kept while a limit covers it. Null while it follows the target. */
  own: Schema.NullOr(ServiceOption),
  holds: HeldPermission,
  because: PermissionReason,
  /** Every option it was given, newest first. */
  history: Schema.Array(OptionSetView),
});
export type ContextPermissionView = typeof ContextPermissionView.Type;

/** The target's own option, and when it was last changed. */
export const TargetOptionView = Schema.Struct({
  option: ServiceOption,
  /** Null while it is where every target starts. */
  lastSet: Schema.NullOr(OptionSetView),
});
export type TargetOptionView = typeof TargetOptionView.Type;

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
  /** The target's matter and not a goal's: the same for every reader. */
  permission: ContextPermissionView,
});
export type SurfaceContextView = typeof SurfaceContextView.Type;

/** A target's contexts, oldest first, as one goal reads them or for the whole target. */
export const SurfaceContextsView = Schema.Struct({
  /** The goal they were read for; null for the whole target. */
  goalId: Schema.NullOr(Schema.String),
  /** What holds for a context without an option of its own. */
  target: TargetOptionView,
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

/** The operator sets what agents may do, for the target or for one context. */
export const PermissionChoice = Schema.Struct({
  /** Null: the target's own option. */
  contextId: Schema.NullOr(Schema.String),
  /** Null: the context follows the target again. The target itself always has one. */
  option: Schema.NullOr(ServiceOption),
});
export type PermissionChoice = typeof PermissionChoice.Type;

/** What is set now: the pages read their own views again. */
export const PermissionSet = Schema.Struct({
  /** False when it was set to this already, so nothing was written and nobody is told. */
  changed: Schema.Boolean,
});
export type PermissionSet = typeof PermissionSet.Type;

/** An option that was not set; `detail` is the sentence the operator or the agent reads. */
export class PermissionRefused extends Schema.TaggedError<PermissionRefused>()(
  "PermissionRefused",
  { detail: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The live feed's headline for a set option: nothing else announces it. */
export const PERMISSION_SET_HEADLINE = "Option set";

/**
 * The live feed's headline for a withdrawal. A new connection comes with its observation's
 * own frame and a dismissal with its triage's; only this act has none of them.
 */
export const CONNECTION_WITHDRAWN_HEADLINE = "Connection withdrawn";
