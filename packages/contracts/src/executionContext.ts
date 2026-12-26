/**
 * Execution contexts: what was reached *through* an in-scope asset (design
 * `2026-12-25-execution-contexts-design.md`).
 *
 * An in-scope asset can make a request on an agent's behalf, and what answers is neither an
 * asset (those need a URL) nor a node of the surface tree (a host is only ever at its root).
 * So it is a record of its own: a **context**, seen from a **vantage** — a host of the
 * surface tree, or another context — and reached by one or more **relationships**, each
 * resting on the **evidence** of observations.
 *
 * This module owns the word lists every read decodes through, what a worker sends about one
 * ({@link ObservationConnectionInput}), and the one place a context's status and impact are
 * worked out ({@link contextStateOf}). The form an address is kept in is
 * `contextAddress.ts`. Browser-safe.
 */
import { Schema } from "effect";

import { optionalNone, optionalNoneId, optionalNoneWord } from "./none";

/**
 * What a context is.
 *
 * - `internal_service` — something else that answers: a backend, an admin panel.
 * - `file_server` — the way in's own host, read through it (`file://`, a traversal that
 *   returns `/etc/passwd`). It never has an address.
 */
export const ExecutionContextKind = Schema.Literals([
  "internal_service",
  "file_server",
]);
export type ExecutionContextKind = typeof ExecutionContextKind.Type;

/** How a way in relates to a context. One word today; the column takes later ones. */
export const ContextRelationshipKind = Schema.Literals(["reaches"]);
export type ContextRelationshipKind = typeof ContextRelationshipKind.Type;

/**
 * What one observation shows of a relationship: something points to the context, a response
 * came from it, harm was shown there (which implies reached), or this way in did not get
 * there.
 */
export const ConnectionShows = Schema.Literals([
  "suggests",
  "reached",
  "impact",
  "not_reached",
]);
export type ConnectionShows = typeof ConnectionShows.Type;

/**
 * What a worker says of one thing its observation reached, or did not reach, through an
 * asset (`connections` on `record_observation`). Every worker pays for these descriptions on
 * every call, so each says only what the word itself does not.
 */
export const ObservationConnectionInput = Schema.Struct({
  via: Schema.NonEmptyString.annotate({
    description:
      "The way in: the node the request went to, on a URL in assets and spelled as in node; or the ctx_… id of a recorded service it went on through.",
  }),
  context: optionalNoneId(Schema.NonEmptyString, {
    description:
      'The ctx_… id of what was reached, when it is already recorded (your task lists them). "new" for another one behind a way in that already reaches one. Otherwise leave it out.',
  }),
  kind: optionalNoneWord(ExecutionContextKind, {
    description:
      "internal_service: something else answered, a backend or an admin panel. file_server: the host's own files were read, by file:// or a traversal that returned a file. Needed for a new one.",
  }),
  name: optionalNone(Schema.String, {
    description: "A short name, like print room. Needed for a new one.",
  }),
  address: optionalNoneId(Schema.NonEmptyString, {
    description:
      "Where it answers, as the target sees it: http://127.0.0.1:4310. Leave it out when you don't know it, and for a file_server.",
  }),
  shows: ConnectionShows.annotate({
    description:
      "suggests: something points to it. reached: a response came from it; a proof that stops at one harmless answer or file is this. impact: harm shown there beyond that, like private data or a change made. These three go with a positive outcome. not_reached: this way in as a whole does not get there, not one refused payload; it goes with a negative outcome.",
  }),
  resource: optionalNone(Schema.String, {
    description: "What was reached there: GET /tags/{id}, or /etc/passwd.",
  }),
});
export type ObservationConnectionInput = typeof ObservationConnectionInput.Type;

/** What `connections` says of itself, on the tool. */
export const OBSERVATION_CONNECTIONS_DESCRIPTION =
  "What was reached on the target's side through an asset you list, when there is any: another service that answered, or the host's own files. One entry per thing reached. A server that only resolved a path itself reached nothing else. For a service behind another one, record the first, then the second in another call whose via is the first one's ctx_… id from the receipt.";

/**
 * What a refused traversal goes on to say where the caller has `connections`: the importer,
 * which refuses the same URLs, has none.
 */
export const TRAVERSAL_CONNECTION_GUIDANCE =
  "What it reached goes in the observation's connections: a file_server when it returned a file of the host, an internal_service only when something else answered, and nothing when the server just resolved the path itself";

/**
 * What the worker that writes a finding's report is told of what the bug reached (round
 * contexts3): in its brief, after a compaction, and on the receipt of a positive it records
 * itself. Said only where there is something reached.
 */
export const FINDING_REACHED_GUIDANCE =
  "The finding stays on the in-scope endpoint: name that as where the bug is, and what was reached through it as the finding's impact, only as far as it was shown. What lies behind the endpoint is not a finding of its own.";

/** Why a loopback URL may not become an asset of a target whose scope does not cover it. */
export const loopbackRefusalOf = (url: string): string =>
  `'${url}' is a loopback address that nothing in scope covers, so it is the target's own and no asset: to you, that address is the operator's machine, so send nothing to it. List the in-scope endpoint your request went to, and put what that reached in the observation's connections: an internal_service with this address when a service answered there, a file_server when it returned a file of the host, and nothing when it is a listener of your own or nothing answered`;

/** One connection as the receipt answers it. */
export const RecordedConnection = Schema.Struct({
  /** The `ctx_…` id to name next time. */
  context: Schema.String,
  kind: ExecutionContextKind,
  /** The name it has, which a known context keeps whatever the call said. */
  name: Schema.String,
  /** False when it joined a context that was already recorded. */
  created: Schema.Boolean,
  /** What the caller did not ask for and should know; absent otherwise. */
  note: Schema.optionalKey(Schema.String),
});
export type RecordedConnection = typeof RecordedConnection.Type;

/** How a context stands, strongest first: a context takes the strongest of its ways in. */
export const CONTEXT_STATUSES = [
  "observed",
  "disputed",
  "suspected",
  "not reached",
  "unproven",
] as const;
export type ContextStatus = (typeof CONTEXT_STATUSES)[number];

/** Whether harm was shown in a context. */
export type ContextImpact = "demonstrated" | "disputed" | "unknown";

/** What one observation says of a way in, as far as its state depends on it. */
export interface ConnectionEvidence {
  readonly shows: ConnectionShows;
  /** False once its observation was dismissed: only counted observations speak. */
  readonly counted: boolean;
  /** Set once the operator took this observation's part back. */
  readonly withdrawnAt: number | null;
}

/** Whether a piece of evidence still speaks. */
export const isStanding = (
  evidence: Pick<ConnectionEvidence, "counted" | "withdrawnAt">,
): boolean => evidence.counted && evidence.withdrawnAt === null;

const wayInStatusOf = (
  evidence: readonly ConnectionEvidence[],
): ContextStatus => {
  const shown = new Set(evidence.filter(isStanding).map((each) => each.shows));
  if (shown.has("reached") || shown.has("impact"))
    return shown.has("not_reached") ? "disputed" : "observed";
  if (shown.has("not_reached")) return "not reached";
  return shown.has("suggests") ? "suspected" : "unproven";
};

export interface ContextState {
  readonly status: ContextStatus;
  readonly impact: ContextImpact;
  /** Each way in's own status, in the order given. */
  readonly waysIn: readonly ContextStatus[];
}

/**
 * How a context stands: the **only** place its status and impact are worked out. Never
 * stored, so a dismissed or withdrawn proof changes what every reader says at once.
 *
 * A context is judged on its own ways in alone, also in a chain. A caller that reads for one
 * goal passes the evidence that goal may read.
 */
export const contextStateOf = (context: {
  readonly waysIn: readonly {
    readonly evidence: readonly ConnectionEvidence[];
  }[];
}): ContextState => {
  const waysIn = context.waysIn.map((way) => wayInStatusOf(way.evidence));
  const impactOn = (status: ContextStatus): boolean =>
    context.waysIn.some(
      (way, index) =>
        waysIn[index] === status &&
        way.evidence.some(
          (each) => isStanding(each) && each.shows === "impact",
        ),
    );
  return {
    status:
      CONTEXT_STATUSES.find((status) => waysIn.includes(status)) ?? "unproven",
    impact: impactOn("observed")
      ? "demonstrated"
      : impactOn("disputed")
        ? "disputed"
        : "unknown",
    waysIn,
  };
};
