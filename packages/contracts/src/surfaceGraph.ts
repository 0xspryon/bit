/**
 * The Surface graph page's two reads (SGP): what the browser had no route for before.
 *
 * Both expose reads bit already makes for its agents, and beside them what only this page
 * counts (`SurfaceNodeCounts`, round graphids): positives at their main place, open questions
 * and unfinished intents, on each node and below it:
 *
 * - **One goal's tree** ({@link GoalSurfaceView}): `surfaceStructure(goalId)` as it is — the
 *   rows `read_surface` and a planner's API structure are made of. Its counts take the goals
 *   the goal reads (surface tree ST4) and leave dismissed observations out, as they do there.
 * - **One node's records for one goal** ({@link SurfaceNodeRecordsView}): the observations
 *   `read_node_observations` reads on that node, the open questions the briefing's own
 *   derivation (`openQuestionsOf`) finds about it, and the goal's unfinished intents that
 *   name it.
 *
 * There is no whole-target list of records: bit lists a node's questions, intents and
 * observations one goal at a time.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { InconclusiveReason } from "./inconclusiveReason";
import { IntentKind } from "./intentKind";
import { ObservationOutcome } from "./observation";
import { SurfaceCounts, SurfaceStructureNode } from "./surface";

/** One goal's surface tree, every node with that goal's counts, in tree order. */
export const GoalSurfaceView = Schema.Struct({
  goalId: Schema.String,
  nodes: Schema.Array(SurfaceStructureNode),
  ...SurfaceCounts,
});
export type GoalSurfaceView = typeof GoalSurfaceView.Type;

/** The goal a record was made under: the reading goal, or one it reads (ST4). */
const RecordGoal = {
  goalId: Schema.String,
  goalTitle: Schema.String,
};

/** One observation recorded on the node, as the sheet lists it. */
export const SurfaceNodeObservation = Schema.Struct({
  observationId: Schema.String,
  /** Its place in the target's record: newer is higher. */
  sequence: Schema.Int,
  /** The single narrow claim it speaks to. */
  claim: Schema.String,
  outcome: ObservationOutcome,
  /** Why an inconclusive one is inconclusive; null otherwise, and for one recorded before reasons existed. */
  inconclusiveReason: Schema.NullOr(InconclusiveReason),
  /** Its worker's model refused part of the test: it counts for no answer. Absent otherwise. */
  workerRefused: Schema.optionalKey(Schema.Literal(true)),
  /** The Caido request ids it cites, in the order given. */
  requestIds: Schema.Array(Schema.String),
  recordedAt: Schema.Finite,
  ...RecordGoal,
});
export type SurfaceNodeObservation = typeof SurfaceNodeObservation.Type;

/**
 * One open question (untested dimension, not yet answered with evidence) about the node:
 * what the tree's Q counts. An answered one is not listed.
 */
export const SurfaceNodeQuestion = Schema.Struct({
  /** `obs_000023#u2`: the address an agent names it by. */
  address: Schema.String,
  text: Schema.String,
  ...RecordGoal,
});
export type SurfaceNodeQuestion = typeof SurfaceNodeQuestion.Type;

/** One unfinished intent that names the node. */
export const SurfaceNodeIntent = Schema.Struct({
  intentId: Schema.String,
  status: Schema.Literals(["proposed", "open", "claimed"]),
  /** The intent's question. */
  text: Schema.String,
  kind: IntentKind,
  ...RecordGoal,
});
export type SurfaceNodeIntent = typeof SurfaceNodeIntent.Type;

/** What one goal has recorded on one node. */
export const SurfaceNodeRecordsView = Schema.Struct({
  goalId: Schema.String,
  /** The node's path, as the tree prints it. */
  path: Schema.String,
  /** Oldest first, as the store reads them. */
  observations: Schema.Array(SurfaceNodeObservation),
  /** The open ones only, in graph order: the newest raising observation first. */
  questions: Schema.Array(SurfaceNodeQuestion),
  /** In the goal's intent order. */
  intents: Schema.Array(SurfaceNodeIntent),
});
export type SurfaceNodeRecordsView = typeof SurfaceNodeRecordsView.Type;
