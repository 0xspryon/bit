/**
 * `read_intent`: one intent in full (findings loop F5).
 *
 * Two readers, one read:
 *
 * - **A planner stage or the goal agent** unfolds what the briefing folds. A finding intent
 *   is one line there (`not confirmed · markers absent · 2 workers`); here it is its claim,
 *   its markers, the intents it builds on, how each worker ended its attempt with what it
 *   saw of each marker, and its observations by id. Scoped to the caller's goal.
 * - **A worker** reads its own intent and — on a finding intent — each exploration intent
 *   it builds on, with every observation in full: a worker has no `read_observation`, and
 *   the linked observations are the reason the intent exists. This is the read the **read
 *   gate** waits for (`tools.ts`): bit refuses a finding-intent worker's writes until it
 *   has read each linked intent, and records each read in the file so the gate survives a
 *   Resume, a reopened session and a server restart (`store.markIntentRead`).
 *
 * An id outside what the caller may read is refused the same way whether it exists or not:
 * nothing of another goal's intent is named.
 */
import {
  CONTESTED_MARK,
  INTENT_KIND_LABELS,
  IntentKind,
  IntentMarker,
  IntentStatus,
  MarkerResult,
  intentResultPhrase,
  markerLines,
  outdatedFactLine,
  WORKER_REFUSED_MARK,
  withInconclusiveReason,
  type Observation,
} from "@bit/contracts";
import { neutraliseTag } from "@bit/prompts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import { attemptEndFacts, intentResultOf } from "../briefing/intentResult";
import { observationRecord } from "../briefing/goalBriefing";
import type { ObservationStore, StoredIntent } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { countedOutcome, storedMarkerResults } from "../run/workerChain";
import { evidenceLines, refusedOf } from "./attemptReads";
import { McpInvocation } from "./invocation";

export const ReadIntentArgs = Schema.Struct({
  intent_id: Schema.NonEmptyString.annotate({
    description: "The intent's id, as your briefing or task names it (int_…).",
  }),
});

/** How one worker ended its attempt on the intent. */
const IntentAttemptWire = Schema.Struct({
  attempt_id: Schema.String,
  /** Its place among the intent's attempts, from 1. */
  number: Schema.Int,
  status: Schema.String,
  /** Its worker's own verdict, or null when it gave none. */
  verdict: Schema.NullOr(Schema.String),
  /** Its worker's model refused part of the test: what, and that its no is no answer. */
  refused: Schema.optional(Schema.String),
  /** The result it gave beside the verdict; absent when it gave none. */
  result: Schema.optionalKey(Schema.String),
  inconclusive_reason: Schema.optionalKey(Schema.String),
  /** The constraint an end `constraint_prohibited` named (surface tree ST3b-2). */
  constraint_id: Schema.optionalKey(Schema.String),
  /** A fact check's end that disagreed with an earlier version of its fact (ST4 fix 1). */
  fact_changed_since: Schema.optionalKey(Schema.String),
  /** What it saw of each declared marker; absent when it reported none. */
  marker_results: Schema.optionalKey(Schema.Array(MarkerResult)),
  reason: Schema.NullOr(Schema.String),
  handoff_summary: Schema.NullOr(Schema.String),
});

export const ReadIntentOutcome = Schema.Struct({
  intent_id: Schema.String,
  goal_id: Schema.String,
  kind: IntentKind,
  question: Schema.String,
  status: IntentStatus,
  /** Where it stands, in its kind's words; absent for an exploration intent. */
  result: Schema.optionalKey(Schema.String),
  /** What a fact-check intent checks; absent for any other kind. */
  statement: Schema.optionalKey(Schema.String),
  /**
   * The nodes of the surface tree it is about, by path, as the tree stands now (surface
   * tree ST2); empty only while the target's tree has no node — its first host is given
   * to every intent that names none.
   */
  nodes: Schema.Array(Schema.String),
  /** A finding intent's declared markers; empty for any other kind. */
  markers: Schema.Array(IntentMarker),
  /** The exploration intents a finding intent builds on; empty for any other kind. */
  linked_intent_ids: Schema.Array(Schema.String),
  /** The finding intents that build on this one; empty when none does. */
  used_by_intent_ids: Schema.Array(Schema.String),
  attempts: Schema.Array(IntentAttemptWire),
  observation_ids: Schema.Array(Schema.String),
  /** All of the above as text, with each observation as the reader's role is given it. */
  record: Schema.String,
});
export type ReadIntentOutcome = typeof ReadIntentOutcome.Type;

/** A `read_intent` this server declined. Nothing was read. */
export class ReadIntentRefused extends Schema.TaggedError<ReadIntentRefused>()(
  "ReadIntentRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "unknown_intent",
      "not_yours",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

const PLANNER_LINES = [
  "One intent of the goal you are working on, in full: its kind, its question — a",
  "finding intent's claim — where it stands, a finding intent's declared markers and",
  "the exploration intents it builds on, a fact check's statement, how each worker",
  "ended its attempt (verdict, result, what it saw of each marker, its reason and its",
  "handoff summary), and its observations by id with each one's line.",
  "",
  "The briefing folds a finding intent and a fact check into one line each. Read one",
  "here before you build on its result, repeat it or contradict it. read_observation",
  "gives any of its observations in full. Only this goal's intents can be read.",
];

const WORKER_LINES = [
  "One intent in full: your own, or — when yours is a finding intent — one of the",
  "exploration intents it builds on. Its question, where it stands, how each worker",
  "ended its attempt, and every observation recorded under it, each as its full record",
  "with the proxy requests it cites.",
  "",
  "On a finding intent, read each intent your task lists under 'It builds on' before",
  "you record anything: bit refuses your record_observation, record_asset and",
  "end_attempt until you have, naming the ones still unread. One read each is enough,",
  "and it is remembered if your session is resumed.",
];

/** The planner stages' and the goal agent's `read_intent`. */
export const ReadIntent = Tool.make("read_intent", {
  description: PLANNER_LINES.join("\n"),
  parameters: ReadIntentArgs,
  success: ReadIntentOutcome,
  failure: ReadIntentRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** The worker's `read_intent`: the same read, scoped to its intent and the ones it builds on. */
export const WorkerReadIntent = Tool.make("read_intent", {
  description: WORKER_LINES.join("\n"),
  parameters: ReadIntentArgs,
  success: ReadIntentOutcome,
  failure: ReadIntentRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

const oneLine = (text: string): string =>
  neutraliseTag(text).replace(/\s+/g, " ").trim();

const observationIndexLine = (observation: Observation): string =>
  `- ${observation.observationId} · ${withInconclusiveReason(observation.outcome, observation.inconclusiveReason)} · ${
    observation.resultLine === null
      ? `tested claim: ${oneLine(observation.testedClaim)}`
      : `result: ${oneLine(observation.resultLine)}`
  }${
    // Not settled once its own attempt's result check disagreed (F5 review 1, L8 / M3).
    observation.triage?.contested === undefined ? "" : ` · ${CONTESTED_MARK}`
  }${observation.workerRefused === true ? ` · ${WORKER_REFUSED_MARK}` : ""}`;

/**
 * One intent as `read_intent` answers it, or `undefined` when no such intent exists.
 *
 * `full` prints every observation's whole record (a worker's read); otherwise each is one
 * line and `read_observation` gives the rest (a planner's). Who may read which intent is
 * the caller's to decide, before this.
 */
export const readIntent = (
  store: ObservationStore["Service"],
  intentId: string,
  options: { readonly full: boolean },
) =>
  Effect.gen(function* () {
    const intent = yield* store.intent(intentId);
    if (intent === undefined) return undefined;
    const rows = yield* store.attemptsForIntent(intentId);
    const observations = [
      ...(yield* store.observationsForIntent(intentId)),
    ].sort((a, b) => a.sequence - b.sequence);
    const unchecked = (yield* store.triagesForIntent(intentId)).some(
      (claim) =>
        claim.uncheckedAt === null &&
        (claim.status === "pending" || claim.status === "running"),
    );
    const usedBy =
      (yield* store.findingLinksForGoal(intent.goalId)).get(intentId) ?? [];
    const nodes = yield* store.intentNodePaths(intentId);
    const result = intentResultOf({
      kind: intent.kind,
      status: intent.status,
      attempts: rows.map(attemptEndFacts),
      positives: observations
        .filter((observation) => countedOutcome(observation) === "positive")
        .map((observation) => ({
          observationId: observation.observationId,
          attemptId: observation.provenance.attemptId,
        })),
      triagePending: unchecked,
    });
    const phrase =
      result === undefined
        ? undefined
        : intentResultPhrase(intent.kind, result);
    const attempts = rows.map((row, index) => {
      const markerResults = storedMarkerResults(row.end_marker_results);
      return {
        attempt_id: row.id,
        number: index + 1,
        status: row.status,
        verdict: row.end_verdict,
        ...(row.end_result === null ? {} : { result: row.end_result }),
        ...(row.end_inconclusive_reason === null
          ? {}
          : { inconclusive_reason: row.end_inconclusive_reason }),
        ...(row.end_constraint_id === null
          ? {}
          : { constraint_id: row.end_constraint_id }),
        ...(row.end_outdated_fact_id === null
          ? {}
          : { fact_changed_since: outdatedFactLine(row.end_outdated_fact_id) }),
        ...(markerResults === undefined
          ? {}
          : { marker_results: markerResults }),
        reason: row.end_reason,
        handoff_summary: row.end_summary,
        ...refusedOf(row),
      };
    });
    return {
      intent_id: intent.intentId,
      goal_id: intent.goalId,
      kind: intent.kind,
      question: intent.question,
      status: intent.status,
      ...(phrase === undefined ? {} : { result: phrase }),
      ...(intent.statement === null ? {} : { statement: intent.statement }),
      nodes,
      markers: intent.markers,
      linked_intent_ids: intent.linkedIntentIds,
      used_by_intent_ids: usedBy,
      attempts,
      observation_ids: observations.map(
        (observation) => observation.observationId,
      ),
      record: intentRecord({
        intent,
        nodes,
        phrase,
        usedBy,
        attempts,
        observations,
        full: options.full,
      }).join("\n"),
    } satisfies ReadIntentOutcome;
  });

/** The intent as text: what {@link ReadIntentOutcome.record} holds. */
const intentRecord = (input: {
  readonly intent: StoredIntent;
  readonly nodes: readonly string[];
  readonly phrase: string | undefined;
  readonly usedBy: readonly string[];
  readonly attempts: ReadIntentOutcome["attempts"];
  readonly observations: readonly Observation[];
  readonly full: boolean;
}): string[] => {
  const { intent } = input;
  const lines: string[] = [
    `## Intent ${intent.intentId} — ${INTENT_KIND_LABELS[intent.kind]}`,
    `${intent.kind === "finding" ? "Claim to confirm" : "Question"}: ${oneLine(intent.question)}`,
    `Status: ${intent.status}${input.phrase === undefined ? "" : ` — ${input.phrase}`}`,
  ];
  if (intent.statement !== null)
    lines.push(`Statement checked: ${oneLine(intent.statement)}`);
  if (input.nodes.length > 0)
    lines.push(
      `Nodes of the surface tree it is about: ${input.nodes.join("; ")}`,
    );
  if (intent.markers.length > 0)
    lines.push(
      ``,
      `Markers (declared before any worker ran, fixed):`,
      ...markerLines(intent.markers).map((line) => `- ${oneLine(line)}`),
    );
  if (intent.linkedIntentIds.length > 0)
    lines.push(
      ``,
      `Built on (exploration intents; read_intent reads each): ${intent.linkedIntentIds.join(", ")}`,
    );
  if (input.usedBy.length > 0)
    lines.push(``, `Used by finding intent(s): ${input.usedBy.join(", ")}`);
  lines.push(``, `Attempts (${String(input.attempts.length)}):`);
  if (input.attempts.length === 0) lines.push(`- none yet`);
  for (const attempt of input.attempts) {
    lines.push(
      `- ${attempt.attempt_id} (attempt ${String(attempt.number)}, ${attempt.status}): ${
        attempt.verdict === null
          ? "no verdict from its worker"
          : `${attempt.verdict}${attempt.result === undefined ? "" : ` · ${attempt.result}`}${attempt.inconclusive_reason === undefined ? "" : ` (${attempt.inconclusive_reason}${attempt.constraint_id === undefined ? "" : ` by ${attempt.constraint_id}`})`}`
      }${attempt.reason === null ? "" : ` — ${oneLine(attempt.reason)}`}${attempt.fact_changed_since === undefined ? "" : ` (${attempt.fact_changed_since})`}`,
    );
    if (attempt.refused !== undefined) lines.push(`    ${attempt.refused}`);
    for (const each of attempt.marker_results ?? [])
      lines.push(
        `    ${each.marker}: ${each.result}${each.note === undefined || each.note === null || each.note.trim() === "" ? "" : ` — ${oneLine(each.note)}`}`,
      );
    if (attempt.handoff_summary !== null)
      lines.push(`    handoff summary: ${oneLine(attempt.handoff_summary)}`);
  }
  lines.push(``, `Observations (${String(input.observations.length)}):`);
  if (input.observations.length === 0) lines.push(`- none recorded`);
  for (const observation of input.observations) {
    if (!input.full) {
      lines.push(observationIndexLine(observation));
      continue;
    }
    const evidence = evidenceLines(observation);
    lines.push(
      ``,
      ...observationRecord(observation),
      // The words name themselves ("triage: valid", "triage pending (…)"): a label in
      // front of them printed "triage: triage: valid" (F5 review 2, N6).
      ...(evidence.triage === undefined ? [] : [`- ${evidence.triage}`]),
      ...(evidence.cited_requests === undefined
        ? []
        : [`- cited requests: ${evidence.cited_requests}`]),
    );
  }
  if (!input.full && input.observations.length > 0)
    lines.push(
      ``,
      `read_observation(observation_id) gives any of them in full.`,
    );
  return lines;
};

/** The refusal for an id the caller may not read: the same whether or not it exists. */
export const unknownIntent = (intentId: string, where: string) =>
  new ReadIntentRefused({
    reason: "unknown_intent",
    detail: `'${intentId}' is not an intent of ${where}; nothing was read.`,
  });

/**
 * `read_intent` for a reader scoped to one goal — a planner round's main agent, a
 * challenger, the goal agent: any intent of the goal its credential names, each
 * observation on one line. An intent of another goal reads exactly like an unknown one.
 */
export const goalReadIntent = (stores: TargetStores["Service"]) =>
  Effect.fn("read_intent")(function* (input: typeof ReadIntentArgs.Type) {
    const caller = yield* McpInvocation;
    if (
      caller._tag !== "round" &&
      caller._tag !== "challenger" &&
      caller._tag !== "goal"
    )
      return yield* new ReadIntentRefused({
        reason: "unauthorized",
        detail:
          "this read is a planner stage's or the goal agent's, and this credential is neither; nothing was read",
      });
    const found = yield* withTargetStore(stores, caller.targetId, (store) =>
      readIntent(store, input.intent_id, { full: false }),
    ).pipe(
      Effect.mapError(
        (failure) =>
          new ReadIntentRefused({
            reason: "unavailable",
            detail: `this goal's target could not be read, so nothing was read: ${failure.message}`,
          }),
      ),
    );
    if (found === undefined || found.goal_id !== caller.goalId)
      return yield* unknownIntent(input.intent_id, `goal ${caller.goalId}`);
    return found;
  });
