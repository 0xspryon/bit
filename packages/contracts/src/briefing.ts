/**
 * The deterministic briefing contract (DECISIONS.md §17 lines 1631-1639).
 *
 * A briefing is rendered from control-plane state at a recorded graph sequence, not
 * from a previous session's transcript. Absent content must never imply absent graph
 * knowledge, so omissions are disclosed explicitly rather than silently truncated.
 *
 * Browser-safe: Effect Schema only.
 */
import { TriageCause } from "./triage";
import { Schema } from "effect";

import { ConstraintKind } from "./constraints";
import { InconclusiveReason } from "./inconclusiveReason";
import { IntentKind, IntentResultView } from "./intentKind";
import { IntentStatus } from "./intent";
import { Observation, ObservationOutcome } from "./observation";
import { SurfaceStructureNode } from "./surface";
import { FindingSummary } from "./findings";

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
  /**
   * Why its outcome is inconclusive (findings loop F1). Absent for any other outcome, and
   * for an inconclusive observation recorded before the reason existed.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  /**
   * Whether this briefing carries that observation: its full record in an intent briefing,
   * its line in a goal briefing (thin briefing 2).
   */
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
  /**
   * The path of the surface node the worker said it is about (encv): a member such as
   * `127.0.0.1:8080 cookie: session`, or any node. Absent for a question about nothing named.
   */
  about: Schema.optionalKey(Schema.String),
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
   * round's number in the goal, the attempts it cited, the conditions they tested under and
   * the main agent's reason — what later rounds read as closing that question only (thin
   * briefing, slice A review 2 M1).
   */
  closure: Schema.optionalKey(
    Schema.Struct({
      roundNumber: Schema.NullOr(Schema.Int),
      attemptIds: Schema.Array(Schema.String),
      conditions: Schema.String,
      reason: Schema.String,
    }),
  ),
  /** For a rejected intent (goal-loop slice 5a): the operator's reason. */
  rejectionReason: Schema.optionalKey(Schema.String),
  /** Who rejected it, in words, when an agent did for the operator (round yolo1). */
  rejectedBy: Schema.optionalKey(Schema.String),
  /**
   * Rejected while it was still proposed (findings loop F8b): a **declined** proposal.
   * Absent for any other intent, and for a rejection written before F8b.
   */
  declined: Schema.optionalKey(Schema.Literal(true)),
  /**
   * A side-quest (findings loop F8b): proposed with `propose_intent` as outside the goal's
   * objective, with the main agent's why. Absent for any other intent. A proposed or declined
   * one is listed on one line under "Side-quests"; an approved one is an ordinary intent.
   */
  sideQuest: Schema.optionalKey(Schema.Struct({ why: Schema.String })),
  /**
   * For a completed intent (bug-forge C3): how each of its workers that called end_attempt
   * ended its attempt — the verdict (null: none, while the goal wound down) and the reason.
   */
  workerEnds: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        attemptId: Schema.String,
        verdict: Schema.NullOr(Schema.String),
        /** Why an inconclusive verdict is inconclusive (findings loop F1); absent for none. */
        inconclusiveReason: Schema.optionalKey(InconclusiveReason),
        /** Its model refused part of the test (round workerfb1): what, and that its end is
         *  no answer. */
        refused: Schema.optionalKey(Schema.String),
        /** The constraint an end `constraint_prohibited` named (round savepause1). */
        constraintId: Schema.optionalKey(Schema.String),
        /** It ended before the operator last resumed the goal (round savepause1). */
        beforeResume: Schema.optionalKey(Schema.Literal(true)),
        reason: Schema.String,
      }),
    ),
  ),
  /**
   * Why a completed-inconclusive intent is inconclusive (findings loop F1): the reason its
   * worker gave when it ended its attempt Inconclusive, the newest such end of its latest
   * run. Absent for any other status and when no such end named one.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  /**
   * The positives of this intent nobody has checked yet (findings loop F4), by observation
   * id — or by the claim's own id while its triage still runs. While there is one the
   * intent reaches no outcome, whatever its workers concluded. Absent when there is none.
   */
  triagePending: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * What the intent is for (findings loop F5). Absent is an exploration intent — the kind
   * every section of the briefing was written for. Any other kind is **folded**: one line
   * in its own section, with {@link result} saying where it stands, and `read_intent`
   * giving the rest.
   */
  kind: Schema.optionalKey(IntentKind),
  /** Where a non-exploration intent stands, in its kind's words. */
  result: Schema.optionalKey(IntentResultView),
  /** The exploration intents a finding intent builds on, in order. */
  linkedIntentIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What a fact-check intent checks. */
  statement: Schema.optionalKey(Schema.String),
  /**
   * The surface nodes it is about (surface tree ST2), by path, in order. Absent for an
   * intent made before intents named nodes.
   */
  nodes: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * For an open intent whose workers' refusals left it without an answer (round workerfb1):
   * one line a refused worker. Nobody works on it, and it waits for a decision.
   */
  refusedWorkers: Schema.optionalKey(Schema.Array(Schema.String)),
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
      /** Why an inconclusive outcome is inconclusive (findings loop F1); absent for none. */
      inconclusiveReason: Schema.optionalKey(InconclusiveReason),
      testedClaim: Schema.String,
    }),
  ),
  lastActions: Schema.Array(Schema.String),
  steers: Schema.Array(
    Schema.Struct({ roundId: Schema.String, message: Schema.String }),
  ),
});
export type RunningAttemptBrief = typeof RunningAttemptBrief.Type;

/** One approved constraint as a briefing lists it (surface tree ST3b-2). */
export const BriefedConstraint = Schema.Struct({
  id: Schema.String,
  kind: ConstraintKind,
  rule: Schema.String,
  /** The node it sits on; null for the whole target. */
  nodePath: Schema.NullOr(Schema.String),
});
export type BriefedConstraint = typeof BriefedConstraint.Type;

/** Where path segments may be ids of one kind (round graphids): a round's butler's to judge. */
export const BriefedMergePlaces = Schema.Struct({
  /** The places, the one with the most segments first. */
  places: Schema.Array(
    Schema.Struct({
      /** The path of the node the segments are under. */
      parent: Schema.String,
      segments: Schema.Array(Schema.String),
      /** The templates already under it. */
      templates: Schema.Array(Schema.String),
      newest: Schema.Finite,
    }),
  ),
  /** Whether a segment is newer than the last look a butler of this target finished. */
  unseen: Schema.Boolean,
});

/**
 * The target's constraints as a round's stages are handed them (surface tree ST3b-2): the
 * approved ones in tree order for every stage, and for the butler also its goal's
 * unjudged proposals and which constraints reach each running attempt.
 */
export const BriefedConstraints = Schema.Struct({
  approved: Schema.Array(BriefedConstraint),
  /** The proposals of this goal's workers nobody has judged, oldest first. */
  pending: Schema.Array(
    Schema.Struct({
      ...BriefedConstraint.fields,
      why: Schema.NullOr(Schema.String),
      attemptId: Schema.NullOr(Schema.String),
      intentId: Schema.NullOr(Schema.String),
      /** Its citations in words: "obs_0041", "request 1188". */
      evidence: Schema.Array(Schema.String),
    }),
  ),
  /** For each running attempt of the goal: the ids of the constraints that reach it. */
  given: Schema.Array(
    Schema.Struct({
      attemptId: Schema.String,
      intentId: Schema.String,
      constraintIds: Schema.Array(Schema.String),
    }),
  ),
});
export type BriefedConstraints = typeof BriefedConstraints.Type;

/**
 * One observation of the goal as the briefing names it (goal port G2; thin briefing 2):
 * every observation has exactly one line, and no briefing prints its body —
 * `read_observation` returns the full record (decision D1).
 */
export const BriefedObservation = Schema.Struct({
  observationId: Schema.String,
  sequence: Schema.Int,
  intentId: Schema.String,
  outcome: ObservationOutcome,
  /**
   * Why its outcome is inconclusive (findings loop F1). Absent for any other outcome, and
   * for an inconclusive observation recorded before the reason existed.
   */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
  /** Its tested claim on one line, cut with an ellipsis past a sentence's length. */
  claim: Schema.String,
  /**
   * What the worker observed, in the claim's terms, on one line (thin briefing 1): the
   * line's content. Null for an observation recorded before migration `0022`, whose line
   * falls back to {@link claim}, labelled as the claim and not as a result.
   */
  resultLine: Schema.NullOr(Schema.String),
  /**
   * Recorded since the goal's previous round's planner was briefed (G2 fix 2's boundary):
   * what changed. Every observation is new to a goal's first round.
   */
  isNew: Schema.Boolean,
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
   * The goal it was recorded under, when that is a goal the reader reads (surface tree ST4)
   * and not the reader's own. Absent for the reader's own observations.
   */
  goalId: Schema.optionalKey(Schema.String),
  /** Whether its intent is finished — completed with any outcome, closed by a planner, or rejected. */
  intentSettled: Schema.Boolean,
  /**
   * The assets it links, in the order the worker sent them, as the surface tree names
   * them (`POST /cart`, `GET /orders/{id}`) — its flow when it names two or more. Empty for
   * an observation with no asset link.
   */
  flow: Schema.Array(Schema.String),
  /**
   * A positive whose triage is pending (findings loop F4): why it could not be checked.
   * Absent for every other observation — a valid positive's line says nothing more.
   */
  triagePending: Schema.optionalKey(Schema.NullOr(TriageCause)),
  /**
   * Contested by its attempt's result check (F5 review 1, L8 / M3): the result its own
   * attempt ended with was dismissed over a request it cites. Its line says so, so a
   * planner does not build on it as settled. Absent for every other observation.
   */
  contested: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Its worker's model refused part of the test (round workerfb1) and it is no positive: it
   * answers nothing. Absent for every other observation.
   */
  workerRefused: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The finding intents that build on this observation's intent (findings loop F5), oldest
   * first: its line ends `→ <intent id>` once the lead has been taken up. Absent when
   * none does — and always for an observation recorded under a non-exploration intent.
   */
  usedBy: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type BriefedObservation = typeof BriefedObservation.Type;

/**
 * Everything one goal holds, as a planner round's input (the spec's decision 11, reshaped
 * by goal port G2 and by the thin briefing of 2026-11-26).
 *
 * **Every observation is named once, on one line; no body is printed.** Until G2 a goal
 * briefing printed every observation in full and grew linearly towards the ceiling, where a
 * round is refused; G2 printed a selection of bodies, and the selection was still three
 * quarters of the text. Now every observation of the goal is named in {@link index} — id,
 * outcome, actors, the worker's result line (or its claim), its flow, what supersedes it —
 * and `read_observation(observation_id)` returns any of them in full (decision D1: no
 * heuristic picks bodies, because which one a round needs cannot be known ahead of time).
 * {@link structure} is the target's surface tree with counts and no observation at all:
 * what is recorded on a node is `read_node_observations(path)` (surface tree ST2).
 *
 * No intent and no observation is omitted or truncated: above the configured ceiling the
 * server still refuses rather than shortening. The one part that is bounded is the rendered
 * API structure, which prints the nodes this goal has something on and counts the rest
 * (ST2 review 1, L1); {@link structure} itself holds every node.
 */
export const GoalBriefing = Schema.Struct({
  targetId: Schema.String,
  goalId: Schema.String,
  /** The goal, in the operator's words. Not settled by any observation below. */
  title: Schema.String,
  /**
   * How the goal ends (round goaldef): whether it ends on a finding, and the operator's
   * criteria for a confident positive and a confident negative, each absent when not set.
   * `endsOnFinding` absent reads as true, which is what every goal was before the field.
   */
  endsOnFinding: Schema.optionalKey(Schema.Boolean),
  positiveCriterion: Schema.optionalKey(Schema.String),
  negativeCriterion: Schema.optionalKey(Schema.String),
  /** The graph sequence this briefing was prepared at. Provenance, not a snapshot. */
  preparedAtSequence: Schema.Number,
  /** Every intent under the goal, oldest first, including completed and rejected ones. */
  intents: Schema.Array(GoalBriefingIntent),
  /**
   * The order the goal's waiting intents start in (round intentorder), and the round that
   * set it last with its reason — both null when no round has: oldest first then. Absent
   * when fewer than two wait and no order is saved, and in a challenger's text.
   */
  runOrder: Schema.optionalKey(
    Schema.Struct({
      intentIds: Schema.Array(Schema.String),
      /** Listed ones not approved yet: each takes its place once the operator approves it. */
      awaitingApproval: Schema.Array(Schema.String),
      roundNumber: Schema.NullOr(Schema.Int),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
  /** Every observation of the goal as the briefing names it, ascending by sequence. */
  index: Schema.Array(BriefedObservation),
  /**
   * The goals this goal reads (surface tree ST4), by id: when there is one, the briefing
   * carries the side-quest rule beside the observations (findings loop F8b). Absent: none.
   */
  readsGoals: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The API structure (surface tree ST2): the target's surface tree, one entry per node,
   * parents before their children, each with what **this goal** has on it. What "Coverage by
   * asset" was until the tree existed.
   */
  structure: Schema.Array(SurfaceStructureNode),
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
   * confirmed — settled — open ones, and ones the operator dismissed as moot (round uata fix),
   * the last two marked so later rounds do not ask them again.
   * Absent on a briefing built before the channels existed.
   */
  operatorQuestions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        questionId: Schema.String,
        number: Schema.Int,
        question: Schema.String,
        state: Schema.Literals(["open", "answered", "dismissed"]),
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
   * The target's constraints (surface tree ST3b-2). Absent while the target has no approved
   * constraint and the goal no proposal waiting for its butler.
   */
  constraints: Schema.optionalKey(BriefedConstraints),
  /**
   * Where path segments may be ids of one kind, for the round's butler to judge (round
   * graphids). Absent when no place of the tree has two segments to compare.
   */
  mergePlaces: Schema.optionalKey(BriefedMergePlaces),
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
  /**
   * The target's findings (findings loop F6a), from every goal, withdrawn ones included,
   * oldest first. Absent while the target has none.
   */
  findings: Schema.optionalKey(Schema.Array(FindingSummary)),
  /**
   * What was reached through the target's in-scope hosts (execution contexts), a line each as
   * this goal reads it, with a last one that counts what is not listed. Absent for none.
   */
  contexts: Schema.optionalKey(
    Schema.Struct({
      total: Schema.Int,
      lines: Schema.Array(Schema.String),
    }),
  ),
  /**
   * Present when the briefing was fitted to the size an agent reads in one piece (ST3c,
   * item 9): the observations and the open questions its two long lists show, the rest
   * counted under each with the read that lists them. Absent: every one is listed.
   *
   * `intentIds` (ST3c fix 1, RV-9): present when even that did not fit — the intents are then
   * one list, one short line each, and these are the ones it shows, in the order it shows
   * them; the rest are counted with the read that lists them.
   */
  listed: Schema.optionalKey(
    Schema.Struct({
      observationIds: Schema.Array(Schema.String),
      questionAddresses: Schema.Array(Schema.String),
      intentIds: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
export type GoalBriefing = typeof GoalBriefing.Type;
