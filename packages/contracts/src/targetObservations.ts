/**
 * The Observations page (A17, round obev): every observation of a target across all its
 * goals, newest first, as the browser reads it — one page of rows, and one record in full
 * for the side panel.
 *
 * **Every record, dismissed ones included.** The other reads of observations go through
 * `counted_observations` and leave out a positive whose triage was dismissed after it was
 * recorded. This page lists it, marked dismissed, because the operator comes here to see
 * what was recorded and what became of it (design review 2, A17 item 1).
 *
 * Read-only: the one thing an operator does here is the existing triage card's three
 * actions, through their existing routes.
 */
import { Schema } from "effect";

import { InconclusiveReason } from "./inconclusiveReason";
import { ObservationConnectionView } from "./executionContextViews";
import { ObservationDimensionView } from "./intent";
import {
  Observation,
  ObservationAssetLink,
  ObservationOutcome,
} from "./observation";
import { TriageCause, TriageDecider, TriageView } from "./triage";

export const OBSERVATION_PAGE_SIZES = [25, 50, 100] as const;
export const DEFAULT_OBSERVATION_PAGE_SIZE = 25;
export const ObservationPageSize = Schema.Literals(["25", "50", "100"]);

/**
 * The outcome filter (A17 O1/O8): one outcome, or `triage_pending` — positives whose triage
 * is pending, the one list of checks that need the operator.
 */
export const ObservationOutcomeFilter = Schema.Literals([
  "positive",
  "negative",
  "inconclusive",
  "triage_pending",
]);
export type ObservationOutcomeFilter = typeof ObservationOutcomeFilter.Type;

/** What a read of the list asks for; every field optional. */
export const TargetObservationsQuery = {
  /** Matched, case-insensitively, against the tested claim and the result line. */
  q: Schema.optional(Schema.String),
  outcome: Schema.optional(ObservationOutcomeFilter),
  /** One goal's id. */
  goal: Schema.optional(Schema.String),
  page: Schema.optional(Schema.FiniteFromString),
  pageSize: Schema.optional(ObservationPageSize),
};

/**
 * Where a positive's triage stands, in one of the five states the intent page shows
 * (design review 2): `valid` (with `contested` when its attempt's result check was later
 * dismissed over a request it cites), `pending` with its cause, `checking` while a triager
 * runs on it after a Re-triage, and `dismissed` — by you or by a re-check, with the reason.
 */
export const ObservationTriageState = Schema.Struct({
  triageId: Schema.String,
  status: Schema.Literals(["valid", "pending", "checking", "dismissed"]),
  cause: Schema.NullOr(TriageCause),
  decidedBy: Schema.NullOr(TriageDecider),
  /** The dismissal's reason (yours, or the triager's). Untrusted text. */
  reason: Schema.NullOr(Schema.String),
  /**
   * Left unchecked in YOLO mode (round yolo1): still `pending`, checked by nobody, and it
   * holds nothing back. Absent otherwise.
   */
  unchecked: Schema.optionalKey(Schema.Literal(true)),
  contested: Schema.optionalKey(
    Schema.Struct({
      decidedBy: Schema.NullOr(TriageDecider),
      /** The requests this observation cites that the dismissed result check was over. */
      requestIds: Schema.Array(Schema.String),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ObservationTriageState = typeof ObservationTriageState.Type;

/** One row of the list: what the row shows and nothing more. */
export const TargetObservationRow = Schema.Struct({
  observationId: Schema.String,
  /** Its number on the target, `#13`. */
  sequence: Schema.Int,
  outcome: ObservationOutcome,
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  testedClaim: Schema.String,
  resultLine: Schema.NullOr(Schema.String),
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  recordedAt: Schema.Finite,
  /** A positive's triage; absent for any other outcome and for an untriaged positive. */
  triage: Schema.optionalKey(ObservationTriageState),
  /** Its worker was refused (round workerfb1): it counts for nothing. Never on a positive. */
  workerRefused: Schema.optionalKey(Schema.Literal(true)),
});
export type TargetObservationRow = typeof TargetObservationRow.Type;

export const TargetObservationsView = Schema.Struct({
  observations: Schema.Array(TargetObservationRow),
  /** Rows the filters leave, across every page. */
  total: Schema.Int,
  /** Every observation on the target, unfiltered: the rail's count. */
  all: Schema.Int,
  page: Schema.Int,
  pageSize: Schema.Int,
  /** The target's goals, newest first, for the Goal filter. */
  goals: Schema.Array(
    Schema.Struct({ goalId: Schema.String, title: Schema.String }),
  ),
});
export type TargetObservationsView = typeof TargetObservationsView.Type;

/** One linked asset, with the Surface graph node it sits on when it has one. */
export const ObservationAssetView = Schema.Struct({
  ...ObservationAssetLink.fields,
  nodePath: Schema.NullOr(Schema.String),
});
export type ObservationAssetView = typeof ObservationAssetView.Type;

/** One observation in full, for the side panel (A17 O3/O4/O7). */
export const TargetObservationDetail = Schema.Struct({
  row: TargetObservationRow,
  /** The stored record, in its format (`caseBased` or `summary`), with its cited requests. */
  observation: Observation,
  /** Its untested dimensions, each with the node it is about when it names one. */
  dimensions: Schema.Array(ObservationDimensionView),
  assets: Schema.Array(ObservationAssetView),
  /**
   * The node its worker placed it on (round ptree), by path: what the panel's Placed on
   * links to in the Surface graph. Null for one recorded before placements, or with none.
   */
  placedOn: Schema.NullOr(Schema.String),
  /** What it reached, or did not reach, through an asset (round contexts3); empty: nothing. */
  connections: Schema.Array(ObservationConnectionView),
  /** The positive's triage claim in full, for the triage card; absent when untriaged. */
  triage: Schema.optionalKey(TriageView),
  intent: Schema.Struct({ intentId: Schema.String, question: Schema.String }),
  attempt: Schema.Struct({
    attemptId: Schema.String,
    definitionId: Schema.NullOr(Schema.String),
    /** Whether it still runs: the triage card's first line says which. */
    running: Schema.Boolean,
  }),
});
export type TargetObservationDetail = typeof TargetObservationDetail.Type;

/** No observation of this id on this target. */
export class ObservationNotFound extends Schema.TaggedError<ObservationNotFound>()(
  "ObservationNotFound",
  { observationId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}
