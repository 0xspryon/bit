/**
 * The deterministic briefing contract (DECISIONS.md §17 lines 1631-1639).
 *
 * A briefing is rendered from control-plane state at a recorded graph sequence, not
 * from a previous session's transcript. Absent content must never imply absent graph
 * knowledge, so omissions are disclosed explicitly rather than silently truncated.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import { IntentStatus } from "./intent";
import {
  Observation,
  ObservationAssetRelation,
  ObservationOutcome,
} from "./observation";

/**
 * How far a recorded untested dimension has actually been taken.
 *
 * - `uninvestigated` — nothing has been recorded against this dimension, and no intent
 *   that declared it still has work outstanding.
 * - `scheduled` — an intent declared this dimension as the one it addresses, and no
 *   addressing observation has landed yet. This says work is *out* for the question, as
 *   distinct from nobody having looked at it.
 * - `addressedInconclusive` — one or more later observations named this dimension, and
 *   every one of them came back `inconclusive`. Work happened; it decided nothing.
 * - `addressedWithEvidence` — at least one later observation named this dimension and
 *   reached `positive` or `negative` relative to its own tested claim.
 *
 * **`scheduled` is not a state a question can enter and never leave.** Once every
 * attempt on every intent that declared it has settled with no addressing observation,
 * it falls back to `uninvestigated` — carrying, in `scheduledBy`, the record that
 * somebody tried (DECISIONS.md §17, "`scheduled` must not become §22's
 * forever-`uncertain`").
 *
 * **`addressedWithEvidence` is not `resolved`, and there is deliberately no such
 * value.** These four say what has been *recorded against* a question. Deciding that a
 * question is settled is a disposition somebody has to take, and nothing in this
 * codebase takes it: there is no finding subsystem, no approval workflow and no
 * closure authority here. A planner reading `addressedWithEvidence` still has to read
 * the observation and judge.
 */
export const FollowUpStatus = Schema.Literals([
  "uninvestigated",
  "scheduled",
  "addressedInconclusive",
  "addressedWithEvidence",
]);
export type FollowUpStatus = typeof FollowUpStatus.Type;

/**
 * An intent that declared it addresses one dimension, and whether its work is done.
 *
 * `addresses_dimension` is stated by whoever creates the intent and recorded as lineage
 * (migration `0009`). It is what makes `scheduled` derivable rather than a stored flag,
 * and it is also what lets a planner answer a dimension with a *new* intent instead of
 * another attempt on the raising one.
 *
 * `attemptsOpen` is the honest half. An intent that declared a dimension and whose every
 * attempt has since settled without recording an addressing observation has *tried*, and
 * the question is open again; this field is how a reader tells that apart from work still
 * running. `attemptsTotal` of zero with `attemptsOpen` true is an intent nothing has been
 * dispatched for yet.
 */
export const DimensionSchedule = Schema.Struct({
  intentId: Schema.String,
  question: Schema.String,
  /**
   * Whether any work on this intent could still produce an addressing observation:
   * true while an attempt is `running` or `uncertain`, and true for an intent that has
   * no attempt yet because nothing has been dispatched for it.
   */
  attemptsOpen: Schema.Boolean,
  attemptsTotal: Schema.Int,
});
export type DimensionSchedule = typeof DimensionSchedule.Type;

/**
 * One observation named in a follow-up relationship, with enough of itself to be
 * judged without a second lookup.
 *
 * `includedInBriefing` is the honest part: a question can be raised or addressed by an
 * observation that this briefing truncated, and a reader has to be able to tell that
 * apart from an observation it can read in full above.
 */
export const ObservationReference = Schema.Struct({
  observationId: Schema.String,
  sequence: Schema.Int,
  outcome: ObservationOutcome,
  /** Whether this briefing carries that observation's full record. */
  includedInBriefing: Schema.Boolean,
});
export type ObservationReference = typeof ObservationReference.Type;

/**
 * One addressable open question: a dimension some observation recorded as untested,
 * plus whatever has since been recorded against it.
 *
 * The `address` is the whole point. Before this, an untested dimension was free text
 * that reappeared in every briefing forever with no way for a later observation to say
 * "this one, I took this on" — so progress on it could only ever be guessed at by
 * matching words. A later observation names the address, the write boundary checks the
 * address exists and belongs to the same intent, and the link is recorded. Nothing is
 * matched fuzzily and nothing is inferred from wording.
 */
export const OpenQuestion = Schema.Struct({
  /** Stable address, built by `dimensionAddress` from the raising row and position. */
  address: Schema.String,
  /** The recorded sentence, verbatim. */
  dimension: Schema.String,
  /** The observation that recorded this dimension as untested. */
  raisedBy: ObservationReference,
  status: FollowUpStatus,
  /** Later observations that explicitly named this address, oldest first. */
  addressedBy: Schema.Array(ObservationReference),
  /**
   * Intents that declared they address this dimension, oldest first.
   *
   * Non-empty with `status: "uninvestigated"` means somebody tried and the question
   * came back open, which is not the same fact as nobody having looked.
   */
  scheduledBy: Schema.Array(DimensionSchedule),
});
export type OpenQuestion = typeof OpenQuestion.Type;

export const Briefing = Schema.Struct({
  targetId: Schema.String,
  intentId: Schema.String,
  /** The broad objective. Finishing a slice does not settle it. */
  goal: Schema.String,
  /** The actionable investigation direction under that goal. */
  intent: Schema.String,
  /** The graph sequence this briefing was prepared at. */
  preparedAtSequence: Schema.Number,
  /**
   * Bounded observations included in full, **oldest first**.
   *
   * Which ones are included is decided newest-first, because a later observation
   * qualifies an earlier one and that is what survives truncation; the order they are
   * then listed in is ascending by sequence, so a briefing built after another
   * observation lands reads as the same record with one more entry rather than as a
   * reshuffled one.
   */
  observations: Schema.Array(Observation),
  /**
   * Observation IDs known to the graph but omitted from this briefing, so a reader
   * can tell truncation from absence of knowledge. Oldest first, like `observations`.
   */
  omittedObservationIds: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
  /**
   * Every untested dimension recorded under this intent, addressed or not.
   *
   * Computed across **all** of the intent's observations rather than only the included
   * ones, because truncating the body must not drop a question: an omitted
   * observation's dimensions stay here, marked as raised by an observation this
   * briefing did not carry. They are not deduplicated by text — two observations that
   * record the same sentence recorded two separate questions, and collapsing them
   * would be exactly the fuzzy matching addresses exist to avoid.
   */
  openQuestions: Schema.Array(OpenQuestion),
});
export type Briefing = typeof Briefing.Type;

/* ── The goal briefing ───────────────────────────────────────────────────────── */

/**
 * One intent of the goal, as the briefing carries it.
 *
 * Deliberately not `IntentView`: that one is a screen's row and carries counts, a
 * suggestion and a claim holder. This is what a planner needs to know about a direction
 * that already exists — what it asks, how far it has got, what evidence it hangs off, and
 * which open question it was created to answer — so a round does not propose a direction
 * the goal is already carrying.
 *
 * `addressesDimension` is the wire alias, the same string {@link OpenQuestion.address}
 * prints, so the two can be matched by identity rather than by wording.
 */
export const GoalBriefingIntent = Schema.Struct({
  intentId: Schema.String,
  /** The actionable direction, verbatim. */
  question: Schema.String,
  status: IntentStatus,
  /** Observation ids this intent was anchored to, in the order they were given. */
  anchoredTo: Schema.Array(Schema.String),
  /** The dimension alias this intent declared it addresses, or null for none. */
  addressesDimension: Schema.NullOr(Schema.String),
  /**
   * For an intent a planner round closed instead of promoting (goal-loop slice 4a): the
   * round's number in the goal, the attempts it cited and the conditions they tested under.
   */
  closure: Schema.optionalKey(
    Schema.Struct({
      roundNumber: Schema.NullOr(Schema.Int),
      attemptIds: Schema.Array(Schema.String),
      conditions: Schema.String,
    }),
  ),
  /** For a rejected intent (goal-loop slice 5a): the operator's reason. */
  rejectionReason: Schema.optionalKey(Schema.String),
});
export type GoalBriefingIntent = typeof GoalBriefingIntent.Type;

/**
 * One running worker attempt, as the round briefing's "Running now" lists it (goal-loop slice
 * 5a): its intent, its worker, how long it has run, its tool calls, what it has recorded,
 * its last few actions and the steers it already got.
 */
export const RunningAttemptBrief = Schema.Struct({
  attemptId: Schema.String,
  intentId: Schema.String,
  question: Schema.String,
  /** harness › model › thinking. */
  worker: Schema.String,
  startedAt: Schema.Finite,
  toolCalls: Schema.Int,
  observations: Schema.Array(
    Schema.Struct({
      observationId: Schema.String,
      outcome: Schema.String,
      testedClaim: Schema.String,
    }),
  ),
  lastActions: Schema.Array(Schema.String),
  steers: Schema.Array(
    Schema.Struct({ roundId: Schema.String, message: Schema.String }),
  ),
});
export type RunningAttemptBrief = typeof RunningAttemptBrief.Type;

/**
 * Why an observation's full record is printed in a goal briefing's Records section (goal
 * port G2, the operator's decisions of 2026-11-21). Any one is enough:
 *
 * - `since_last_round` — recorded since the goal's previous round began (since its planner
 *   was briefed, G2 fix 2): what changed, including what was recorded while it ran.
 * - `latest` — no later observation supersedes it: the latest on its assets for its claim
 *   under its actors (see {@link BriefedObservation.supersededBy}).
 * - `open_work` — an open intent anchors to it, or it is the unsuperseded raiser or addresser
 *   of a question that is not addressed with evidence — unless that question's raiser is
 *   condensed by the settled rule below and no live intent declares its address (the
 *   operator's "variant c"): then the question pins neither its raiser nor its addressers.
 *   A finished intent that once declared the address does not count.
 * - `unlinked` — it links no asset, so the coverage index cannot name it under one.
 *
 * **A settled intent's older observations are condensed** (G2 fix 1, operator 2026-11-21):
 * when the observation's intent is finished — completed with any outcome, closed by a
 * planner, or rejected ({@link BriefedObservation.intentSettled}) — and it is not
 * `since_last_round`, neither `latest` nor `unlinked` applies to it, **unless it is
 * positive**: a positive observation keeps the reasons it has. `since_last_round` and
 * `open_work` still pin it.
 *
 * None of them: the observation is **condensed** to its line in the coverage index, and
 * `read_observation` returns it in full.
 */
export const BriefingRecordReason = Schema.Literals([
  "since_last_round",
  "latest",
  "open_work",
  "unlinked",
]);
export type BriefingRecordReason = typeof BriefingRecordReason.Type;

/**
 * One observation of the goal as the briefing names it (goal port G2): every observation
 * has one, whether its body is printed or not.
 */
export const BriefedObservation = Schema.Struct({
  observationId: Schema.String,
  sequence: Schema.Int,
  intentId: Schema.String,
  outcome: ObservationOutcome,
  /** Its tested claim on one line, cut with an ellipsis past a sentence's length. */
  claim: Schema.String,
  /**
   * The actor roles it was recorded under (G2 fix 1): each actor's label — its account, or
   * `anonymous` when unauthenticated, with `/role` when a role is recorded and differs from
   * the account — Unicode-normalised (NFKC), case folded, whitespace collapsed,
   * deduplicated and sorted, over every case. A summary-format observation has one label,
   * its `conditions.account`. Empty when the record names no actor or an actor without a
   * label: then its actors are unknown, and it neither supersedes nor is superseded.
   * Superseding compares the same actors as (account, role) pairs, not these labels: an
   * account named `alice/shopper` and `alice` as `shopper` print alike and differ (G2 fix 2).
   */
  actors: Schema.Array(Schema.String),
  /**
   * The later observation that supersedes it, or null: one on the same assets (every asset
   * this one is about, by raw identity) with the same tested claim (compared after Unicode
   * NFKC normalisation, case folding, whitespace collapsing and dropping trailing
   * punctuation) **and the same {@link actors}**, recorded later — except that a conclusive
   * outcome (positive or negative) is never superseded by an inconclusive one. The newest
   * such observation is named. An observation with no asset link, or whose actors are
   * unknown, is never superseded.
   */
  supersededBy: Schema.NullOr(Schema.String),
  /**
   * Whether its intent is finished — completed with any outcome, closed by a planner, or
   * rejected — which condenses it once it was recorded before the previous round began,
   * unless it is positive (see {@link BriefingRecordReason}).
   */
  intentSettled: Schema.Boolean,
  /** Why its full record is in Records; empty when it is condensed to its line. */
  recordBecause: Schema.Array(BriefingRecordReason),
  /**
   * The assets it links, in the order the worker sent them, as the coverage index shows
   * them (`POST /cart`, `GET /orders/{id}`) — its flow when it names two or more. Empty for
   * an observation with no asset link.
   */
  flow: Schema.Array(Schema.String),
});
export type BriefedObservation = typeof BriefedObservation.Type;

/** One observation's line under an asset of the coverage index (goal port G2). */
export const CoverageLine = Schema.Struct({
  observationId: Schema.String,
  /** How it links the asset (or the grouped assets): tested, used, or both. */
  relations: Schema.Array(ObservationAssetRelation),
  /**
   * Under an endpoint template that groups several assets, the member paths this
   * observation links; empty otherwise.
   */
  members: Schema.Array(Schema.String),
});
export type CoverageLine = typeof CoverageLine.Type;

/**
 * One endpoint line of the coverage index (goal port G2): one asset, or — for display only
 * — several whose paths differ only in id-like segments (numbers, UUIDs, long hex), under
 * one `{id}` template. Asset identity is not changed by the grouping.
 */
export const CoverageEndpoint = Schema.Struct({
  /** `METHOD /path`, or `METHOD /path/{id}` for a group. */
  label: Schema.String,
  members: Schema.Array(
    Schema.Struct({
      assetId: Schema.String,
      identity: Schema.String,
      path: Schema.String,
    }),
  ),
  lines: Schema.Array(CoverageLine),
});
export type CoverageEndpoint = typeof CoverageEndpoint.Type;

/** One host of the coverage index and the endpoints under it (goal port G2). */
export const CoverageHost = Schema.Struct({
  /** `host:port`. */
  host: Schema.String,
  /** The host asset itself, when an observation linked the host and not an endpoint. */
  hostAssetId: Schema.NullOr(Schema.String),
  /** Observations that linked the host asset itself. */
  lines: Schema.Array(CoverageLine),
  endpoints: Schema.Array(CoverageEndpoint),
});
export type CoverageHost = typeof CoverageHost.Type;

/**
 * Everything one goal holds, as a planner round's input (the spec's decision 11, reshaped
 * by goal port G2 on the operator's decisions of 2026-11-21).
 *
 * **Every observation is named; bodies are selected; the rest is one call away.** Until G2
 * a goal briefing selected nothing — every observation in full — and a long hunt grew it
 * linearly towards the ceiling, where a round is refused. Now every observation of the goal
 * is still *named* — its id, outcome, one-line claim and the assets it links, in
 * {@link index} and under each of its assets in {@link coverage} — while only the bodies
 * that matter to this round are printed in full (see {@link BriefingRecordReason}).
 * The rest are **condensed** to their line, listed in {@link condensedObservationIds}, and
 * `read_observation(observation_id)` returns any of them in full. A planner can therefore
 * account for every observation; it is not given every body.
 *
 * This is not {@link Briefing}'s truncation either: an intent briefing drops whole
 * observations past a limit and lists their ids; a goal briefing drops none.
 * `omittedObservationIds`/`truncated` are gone from this shape because nothing is omitted
 * and nothing is truncated; {@link condensedObservationIds} says the true thing — whose
 * body is not printed. Above the configured ceiling the server still refuses rather than
 * shortening.
 */
export const GoalBriefing = Schema.Struct({
  targetId: Schema.String,
  goalId: Schema.String,
  /** The goal, in the operator's words. Not settled by any observation below. */
  title: Schema.String,
  /** The graph sequence this briefing was prepared at. Provenance, not a snapshot. */
  preparedAtSequence: Schema.Number,
  /** Every intent under the goal, oldest first, including completed and rejected ones. */
  intents: Schema.Array(GoalBriefingIntent),
  /**
   * Every observation under every intent of the goal, **ascending by sequence**, as stored:
   * the records the Records section prints from, and what a host-side reader needs.
   */
  observations: Schema.Array(Observation),
  /** Every observation of the goal as the briefing names it, ascending by sequence. */
  index: Schema.Array(BriefedObservation),
  /** The coverage index: host → endpoint, each with the lines of what linked it. */
  coverage: Schema.Array(CoverageHost),
  /**
   * The observations named but not printed in full, ascending by sequence: the checkable
   * form of "bodies were selected". `read_observation` returns each in full.
   */
  condensedObservationIds: Schema.Array(Schema.String),
  /**
   * Why this round started and what changed since the previous one, rendered, when the
   * caller has it (a round's stage); the Briefing tab passes what changed alone.
   */
  opening: Schema.optionalKey(Schema.String),
  /**
   * Every untested dimension raised anywhere under the goal, with its state derived from
   * the whole goal.
   *
   * One row per dimension *identity*, across every intent of the goal. A dimension raised
   * under one intent and declared by a sibling intent of the same goal is `scheduled` here
   * — as it also is in that intent's own {@link Briefing}, which derives the same answer
   * from the same stored declaration. What is different is the scope of the list: this one
   * holds every dimension the goal has raised, grouped in one pass, where N intent
   * briefings hold N partial lists.
   *
   * Nothing is collapsed by wording: two observations that recorded the same sentence
   * recorded two dimensions and stay two rows, exactly as in
   * {@link Briefing.openQuestions}. The de-duplication is on dimension id and nothing
   * else, which is what `addresses_dimension` exists to make possible.
   */
  openQuestions: Schema.Array(OpenQuestion),
  /**
   * How many characters the rendered briefing is.
   *
   * Carried so the operator watches the brief grow towards the ceiling instead of
   * discovering the wall when a round is refused. It is the length of the rendered text
   * and **not** printed inside it: a number that described the text it sits in would both
   * be its own fixed point and move every byte after it on each write, which is what
   * prefix stability costs to lose.
   *
   * Characters, not tokens, because no tokenizer exists on this seam. A character count is
   * an approximation of what a model will be charged for, and it is the honest kind: it is
   * visibly not a token count rather than a token count that is quietly wrong.
   */
  sizeChars: Schema.Int,
  /**
   * The planner questions the goal's rounds asked the operator (goal-loop slice 4b, H5's
   * "Questions to the operator"), oldest first: answered ones with the answer the operator
   * confirmed — settled — and open ones, marked so later rounds do not ask them again.
   * Absent on a briefing built before the channels existed.
   */
  operatorQuestions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        questionId: Schema.String,
        number: Schema.Int,
        question: Schema.String,
        state: Schema.Literals(["open", "answered"]),
        answer: Schema.NullOr(Schema.String),
        answeredAt: Schema.NullOr(Schema.Finite),
      }),
    ),
  ),
  /**
   * The planner notes waiting to be resolved (H5's "Notes from the operator"), oldest first:
   * the set a round started on this briefing takes. Absent as {@link operatorQuestions} is.
   */
  operatorNotes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        noteId: Schema.String,
        number: Schema.Int,
        text: Schema.String,
        harnessSessionId: Schema.NullOr(Schema.String),
        sentAt: Schema.Finite,
      }),
    ),
  ),
  /**
   * The "Planner notes" brief as this target has it, rendered over
   * {@link operatorNotes} — the section the briefing prints them in. Absent, or empty, when
   * no note waits.
   */
  notesSection: Schema.optionalKey(Schema.String),
  /**
   * The goal's worker attempts running right now (goal-loop slice 5a, "Running now"): what a
   * round's main agent may steer. Absent, or empty, when none runs.
   */
  runningNow: Schema.optionalKey(Schema.Array(RunningAttemptBrief)),
  /**
   * The coverage gap, as a hint (goal port G1): the target's in-scope endpoints no
   * observation of this goal linked as `tested`, oldest first, at most a few named and the
   * rest counted. `inScope` is how many in-scope endpoints the target knows. Absent when it
   * knows none, and — since goal port G2 — while the goal has no observation, so an empty
   * goal's first round is not planned from an endpoint list. A reference, not a to-do: an
   * endpoint is untested here when no observation *linked* it.
   */
  untestedEndpoints: Schema.optionalKey(
    Schema.Struct({
      inScope: Schema.Int,
      shown: Schema.Array(
        Schema.Struct({ assetId: Schema.String, identity: Schema.String }),
      ),
      more: Schema.Int,
    }),
  ),
});
export type GoalBriefing = typeof GoalBriefing.Type;
