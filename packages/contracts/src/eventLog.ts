/**
 * The Event log page (A18, round obev): every event bit recorded on a target, newest first,
 * as the browser reads it.
 *
 * **Read-only and derived.** An event is the target's own `events` row (`event.ts`); this
 * module names its kind for a person (a short label and one of eleven groups), and shapes
 * one page of rows with who caused each, what it is about and a few detail chips. Nothing
 * here is stored: the labels and groups are a fixed map, and a kind the map does not know
 * shows its raw name in the group Other, so no event drops out of the log or its filter.
 */
import { Schema } from "effect";

/* ── Kinds: labels and groups ─────────────────────────────────────────────────── */

/**
 * The Kind filter's groups, in the menu's order (A18 E7, review 2 item 4): every kind lands
 * in exactly one, Other holding the rest.
 */
export const EVENT_GROUPS = [
  "goals",
  "planner",
  "intents",
  "attempts",
  "observations",
  "triage",
  "findings",
  "facts",
  "assets",
  "scope",
  "other",
] as const;

export const EventGroup = Schema.Literals(EVENT_GROUPS);
export type EventGroup = typeof EventGroup.Type;

/** What the Kind menu calls each group. */
export const EVENT_GROUP_LABELS: Readonly<Record<EventGroup, string>> = {
  goals: "Goals",
  planner: "Planner",
  intents: "Intents",
  attempts: "Attempts",
  observations: "Observations",
  triage: "Triage",
  findings: "Findings",
  facts: "Facts & constraints",
  assets: "Assets",
  scope: "Scope",
  other: "Other",
};

/**
 * A short label for every kind bit writes, as the row shows it; the raw kind is the row's
 * tooltip and heads its expanded pairs. `eventLog.test.ts` (server) fails when the server
 * writes a kind that is not here. Older kinds still in logs (`fact.saved`, …) keep theirs.
 */
export const EVENT_KIND_LABELS: Readonly<Record<string, string>> = {
  // Goals
  "goal.added": "Goal added",
  "goal.paused": "Goal paused",
  "goal.resumed": "Goal resumed",
  "goal.ended": "Goal ended",
  "goal.wound_down": "Goal wound down",
  "goal.yolo_requested": "YOLO mode asked for",
  "goal.yolo_on": "YOLO mode turned on",
  "goal.yolo_off": "YOLO mode turned off",
  "goal.reads.linked": "Goal reads linked",
  "goal.reads.unlinked": "Goal reads unlinked",
  "goal.loop.round_refused": "Planner round refused",
  // Planner
  "plan.round.started": "Planner round started",
  "plan.round.settled": "Planner round settled",
  "plan.round.steered": "Goal agent steered the round",
  "plan.round.steer.queued": "Steer queued for the round",
  "plan.round.steer.not_delivered": "Steer not delivered",
  "plan.question.asked": "Planner asked a question",
  "plan.question.answered": "Planner question answered",
  "plan.question.reopened": "Planner question reopened",
  "plan.question.dismissed": "Planner question dismissed",
  "plan.note.sent": "Note sent to the planner",
  "plan.note.resolved": "Planner note resolved",
  "plan.order.set": "Planner set the run order",
  "plan.attempt.steered": "Planner steered a worker",
  "plan.attempt.stopped": "Planner stopped a worker",
  "plan.draft.saved": "Planner draft saved",
  "plan.suggestion.appended": "Planner suggestion added",
  // Intents
  "intent.added": "Intent added",
  "intent.approved": "Intent approved",
  "intent.rejected": "Intent rejected",
  "intent.abandoned": "Intent abandoned",
  "intent.released": "Intent released",
  "intent.reopened": "Intent reopened",
  "intent.reopened_without_outcome": "Intent reopened without an outcome",
  "intent.resume_queued": "Resume queued by the planner",
  "intent.closed_by_planner": "Intent closed by planner",
  "intent.completed": "Intent completed",
  "intent.attempt_ended": "Attempt ended",
  "intent.goal_message": "Message to worker",
  "intent.handoff": "Hand-off to the next worker",
  "intent.chain": "Worker chain set",
  "intent.chain.none_ran": "No worker ran",
  "intent.chain.no_result": "Chain ended without a result",
  "intent.attempt_checked": "Worker checked for a refusal",
  "intent.chain.refused": "Chain ended refused",
  "intent.fallback.runs": "Fallback worker runs",
  "intent.fallback.skipped": "Fallback worker skipped",
  "intent.chain.parked": "Chain parked",
  "intent.chain.paused": "Chain paused",
  "intent.chain.start_refused": "Chain start refused",
  "intent.chain.wound_down": "Chain wound down",
  "intent.critical_action.requested": "Critical action asked",
  "intent.critical_action.settled": "Critical action decided",
  "intent.dispatch.refused": "Worker start refused",
  "intent.worker_failed": "Worker failed",
  "intent.worker_skipped": "Worker skipped",
  "intent.worker_suggested": "Worker suggested",
  "intent.wake.waiting": "Intent waiting to wake",
  // Attempts
  "attempt.started": "Attempt started",
  "attempt.settled": "Attempt settled",
  // Observations
  "observation.recorded": "Observation recorded",
  "observation.moved": "Observation moved",
  "connection.withdrawn": "Connection withdrawn",
  "permission.set": "Option set",
  // Triage
  "observation.triage.started": "Triage started",
  "observation.triage.valid": "Triage valid",
  "observation.triage.pending": "Triage pending",
  "observation.triage.marked_valid": "Marked valid",
  "observation.triage.retriage_requested": "Re-triage",
  "observation.triage.dismissed": "Triage dismissed",
  "observation.triage.operator_dismissed": "Dismissed by you",
  "observation.triage.voided": "Triage voided",
  "observation.triage.unchecked": "Positive left unchecked",
  "intent.chain.triage_pending": "Intent waits on triage",
  // Findings
  "finding.stored": "Finding stored",
  "finding.updated": "Finding updated",
  "finding.withdrawn": "Finding withdrawn",
  "report.submitted": "Report submitted",
  "report.triaging": "Report being triaged",
  "report.reviewing": "Report under review",
  "report.review_failed": "Report review failed",
  "report.accepted": "Report accepted",
  "report.dismissed": "Report dismissed",
  "report.returned": "Report returned",
  "report.rerun": "Report check re-run",
  "report.unchecked": "Report left unchecked",
  // Facts & constraints
  "fact.written": "Fact written",
  "fact.edited": "Fact edited",
  "fact.retired": "Fact retired",
  "fact.moved": "Fact moved",
  "fact.kept": "Fact kept",
  "fact.contradicted": "Fact contradicted",
  "fact.contradiction_withdrawn": "Fact mark withdrawn",
  "fact.saved": "Fact saved for review",
  "fact.approved": "Fact approved",
  "fact.declined": "Fact declined",
  "constraint.proposed": "Constraint proposed",
  "constraint.judged": "Constraint judged",
  "constraint.written": "Constraint written",
  "constraint.approved": "Constraint approved",
  "constraint.rejected": "Constraint rejected",
  "constraint.edited": "Constraint edited",
  "constraint.moved": "Constraint moved",
  "constraint.retired": "Constraint retired",
  "constraint.deleted": "Constraint deleted",
  // Assets
  "asset.recorded": "Asset recorded",
  "asset.imported": "Asset imported",
  // Scope
  "scope.entry.added": "Scope entry added",
  "scope.entry.removed": "Scope entry removed",
  "scope.host.labelled": "Host labelled",
  "scope.host.label.cleared": "Host label cleared",
  "scope.asset.labelled": "Asset labelled",
  "scope.asset.label.cleared": "Asset label cleared",
  // Other
  "goal.defaults.saved": "Goal defaults saved",
  "agent.deleted": "Agent deleted",
  "agent.continuation.requested": "Continuation asked",
  "brief.deleted": "Brief deleted",
  "surface.merged": "Surface nodes merged",
  "surface.split": "Surface template split",
};

/** A kind's label, or the raw kind when the map does not know it. */
export const eventLabel = (kind: string): string =>
  EVENT_KIND_LABELS[kind] ?? kind;

/** Kinds that do not go by their first word (review 1 item 3, review 2 item 4). */
const GROUP_EXCEPTIONS: Readonly<Record<string, EventGroup>> = {
  "intent.chain.triage_pending": "triage",
  "goal.defaults.saved": "other",
};

const GROUP_BY_FIRST_WORD: Readonly<Record<string, EventGroup>> = {
  goal: "goals",
  plan: "planner",
  intent: "intents",
  attempt: "attempts",
  observation: "observations",
  connection: "observations",
  permission: "scope",
  finding: "findings",
  report: "findings",
  fact: "facts",
  constraint: "facts",
  asset: "assets",
  scope: "scope",
};

/**
 * The one group a kind is in: a fixed map, then the first word, then Other. An unlabelled
 * kind is Other too, so it is never filtered out of every group.
 */
export const eventGroupOf = (kind: string): EventGroup => {
  const exception = GROUP_EXCEPTIONS[kind];
  if (exception !== undefined) return exception;
  if (EVENT_KIND_LABELS[kind] === undefined) return "other";
  if (kind.startsWith("observation.triage.")) return "triage";
  return GROUP_BY_FIRST_WORD[kind.split(".")[0] ?? ""] ?? "other";
};

/* ── The read ─────────────────────────────────────────────────────────────────── */

/** 50 a page by default (A18 E1): event rows are short and a planner round writes twenty. */
export const EVENT_PAGE_SIZES = [25, 50, 100] as const;
export const DEFAULT_EVENT_PAGE_SIZE = 50;
export const EventPageSize = Schema.Literals(["25", "50", "100"]);

/**
 * What a read of the log asks for. `groups` is a comma-separated list of {@link EventGroup}s;
 * absent, empty, or every group means every kind. An unknown group name is ignored.
 */
export const EventsQuery = {
  q: Schema.optional(Schema.String),
  groups: Schema.optional(Schema.String),
  page: Schema.optional(Schema.FiniteFromString),
  pageSize: Schema.optional(EventPageSize),
};

/** The groups a `groups` parameter names, in menu order, unknown names dropped. */
export const parseEventGroups = (
  value: string | undefined,
): readonly EventGroup[] => {
  if (value === undefined) return [];
  const asked = new Set(value.split(",").map((each) => each.trim()));
  return EVENT_GROUPS.filter((group) => asked.has(group));
};

/**
 * Who caused an event, read from its caller scope (A18, review 1 item 1): the operator, a
 * planner round (with its number in its goal), the goal agent, a worker's attempt (its
 * worker definition), the scope importer, or bit itself.
 */
export const EventCause = Schema.Struct({
  kind: Schema.Literals([
    "operator",
    "round",
    "goal_agent",
    "attempt",
    "import",
    "bit",
  ]),
  roundId: Schema.optionalKey(Schema.String),
  /** The round's number among its goal's rounds, from 1, when it is known. */
  roundNumber: Schema.optionalKey(Schema.Int),
  attemptId: Schema.optionalKey(Schema.String),
  /** The attempt's worker definition, when it is known. */
  definitionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type EventCause = typeof EventCause.Type;

/** What an event is about: up to one goal, intent, attempt and observation, each a link. */
export const EventAbout = Schema.Struct({
  goal: Schema.NullOr(
    Schema.Struct({ goalId: Schema.String, title: Schema.String }),
  ),
  intent: Schema.NullOr(
    Schema.Struct({ intentId: Schema.String, question: Schema.String }),
  ),
  attempt: Schema.NullOr(
    Schema.Struct({
      attemptId: Schema.String,
      definitionId: Schema.NullOr(Schema.String),
    }),
  ),
  observation: Schema.NullOr(
    Schema.Struct({ observationId: Schema.String, sequence: Schema.Int }),
  ),
});
export type EventAbout = typeof EventAbout.Type;

/** One key–value pair of an event's payload, as bit stored the key; the value as text. */
export const EventPair = Schema.Struct({
  key: Schema.String,
  value: Schema.String,
});
export type EventPair = typeof EventPair.Type;

export const EventRowView = Schema.Struct({
  eventId: Schema.String,
  sequence: Schema.Int,
  kind: Schema.String,
  recordedAt: Schema.Finite,
  cause: EventCause,
  about: EventAbout,
  /** The kind's few detail chips (review 2's table), in order; never JSON. */
  chips: Schema.Array(Schema.String),
  /** Every scalar pair of its payload, for the expanded row. */
  pairs: Schema.Array(EventPair),
});
export type EventRowView = typeof EventRowView.Type;

export const EventsView = Schema.Struct({
  events: Schema.Array(EventRowView),
  /** Rows the filters leave, across every page. */
  total: Schema.Int,
  /** Every event on the target, unfiltered. */
  all: Schema.Int,
  page: Schema.Int,
  pageSize: Schema.Int,
});
export type EventsView = typeof EventsView.Type;

/** The words for who caused an event: You, Planner round 12, Goal agent, … */
export const eventCauseWords = (cause: EventCause): string => {
  switch (cause.kind) {
    case "operator":
      return "You";
    case "round":
      return cause.roundNumber === undefined
        ? "Planner round"
        : `Planner round ${String(cause.roundNumber)}`;
    case "goal_agent":
      return "Goal agent";
    case "attempt":
      return `${cause.definitionId ?? "worker"} · ${shortAttemptId(cause.attemptId ?? "")}`;
    case "import":
      return "Scope import";
    case "bit":
      return "bit";
  }
};

/** An attempt id cut short for a row: `att_1a298dd0…`. */
export const shortAttemptId = (attemptId: string): string =>
  attemptId.length > 12 ? `${attemptId.slice(0, 12)}…` : attemptId;
