/**
 * The event log and the outbox, as contracts (DECISIONS.md §3 "append-only message
 * storage", §6 "the outbox pattern", "outbox meaning and delivery guarantees", §8
 * "durable ordered reads").
 *
 * **What an event is here.** One immutable record that a mutation happened, carrying a
 * store-assigned per-target `sequence`. §8 is what the sequence is for: a consumer reads
 * committed events from SQLite in ascending sequence order after its cursor, and a PubSub
 * wake-up is advisory rather than the delivery guarantee — so a crash between commit and
 * notification cannot strand committed work. Sprint 02 writes these; Sprint 03 reads
 * them. Nothing here is event sourcing: the domain tables hold current state, and an
 * event is a record that it changed, not the only copy of it.
 *
 * **What an outbox request is here.** A durable *side-effect request*, committed in the
 * same transaction as the domain change that implies it. §6: an autonomous tool runs for
 * weeks and will crash mid-operation, so state and the actions it implies commit
 * atomically. It explicitly does **not** give exactly-once remote execution — if a remote
 * action succeeds and the process dies before recording that, the outcome is ambiguous —
 * which is why every request type carries a stated {@link OutboxRecoveryPolicy}.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/**
 * The event kinds this build writes.
 *
 * One per mutation, named `<subject>.<what happened>` in the past tense, because an event
 * records something that is already true. A reader must tolerate a kind it does not know
 * rather than failing: the set only grows, and a Sprint 03 consumer will meet events
 * written by a later build. {@link RecordedEvent}'s `kind` is therefore `Schema.String`
 * and not this union — this is what *we* write, not what a reader may receive.
 *
 * **The first two that are not content mutations.** `asset.recorded`, `intent.added` and
 * `observation.recorded` all say that something was added to the graph.
 * `attempt.started` and `attempt.settled` say that a run happened, which nothing in the
 * log used to record: an attempt row carried its own status and the log was silent about
 * the one thing an operator most often asks after the fact — when work ran, under which
 * intent, and what became of it.
 *
 * They are a pair and the pairing is the point. Every `attempt.started` is answered by at
 * least one `attempt.settled`, written either by the supervisor that owned the run or, if
 * that process died, by the recovery sweep that reconciled the row it left behind. A
 * `started` with no `settled` therefore means one thing only: that attempt is still
 * running, or no sweep has reached it yet.
 *
 * **At least one, not exactly one**, and the extra case is worth knowing about rather than
 * being surprised by. `uncertain` is terminal for authority but not for knowledge, so a
 * later sweep that gets a definite answer refines it — and that refinement is a second
 * state change, so it appends a second `attempt.settled`. Observed end to end: a process
 * killed mid-run left its attempt `running`; a restart with no harness recorded
 * `uncertain` (`settledBy: "recovery"`, `disposition: "uncertain"`); a restart with one
 * recorded `succeeded` (`settledBy: "recovery"`, `disposition: "refined"`). A reader that
 * wants the current answer takes the **last** `attempt.settled` for a subject, and the
 * earlier ones are the record of what was known when.
 *
 * Neither carries an outbox request. Starting a run obliges nothing outside this
 * database — the harness session is created before the row is written, not because of it
 * — and §6 defines the outbox as a queue of side-effect *requests*. An empty obligation
 * would be a row a dispatcher had to learn to skip.
 *
 * **`goal.added` and `goal.ended` are the other pair, and they are not a started/settled
 * pair.** A goal is ended at most once — a second ending is refused, not appended — so
 * `goal.ended` is never a refinement of an earlier one the way a later `attempt.settled`
 * can be. A `goal.added` with no `goal.ended` means the goal is still active. Goals that
 * predate these events (minted by `seedAttempt` before goals had a lifecycle) have neither:
 * the log does not claim to have witnessed their creation. Both are host-originated, so
 * `intentId` and `attemptId` are null and `callerScope` is the host's own, as for
 * `intent.added`, and neither carries an outbox request — creating or ending a goal
 * obliges nothing outside this database.
 *
 * **`intent.abandoned` is the operator dropping a direction, and it is the only intent
 * lifecycle change that is an event of its own.** A claim is followed by the
 * `attempt.started` it was taken for, and a release is the other face of the
 * `attempt.settled` that caused it, so a second event for either would say the same thing
 * twice. An abandonment has no attempt behind it and nothing else in the log would record
 * that a person decided it. Host-originated, like `goal.ended`: `intentId` and `attemptId`
 * are null and the subject is the intent.
 *
 * **`intent.released` is the startup sweep giving back a claim nothing was working.** A
 * claim is normally released by the settlement of the attempt holding it, which writes
 * `attempt.settled`. When the process died before the attempt row was written there is no
 * attempt to settle, so the release is its own event: `recovery` is the releaser, the payload
 * names the attempt the claim pointed at and the status that row held (null when it had
 * none), and the intent returns to `open`, never `answered`.
 *
 * **`plan.round.started` and `plan.round.settled` are the third started/settled pair, and
 * they exist for a reason the other two do not have.** A planner round's prose is *not*
 * recorded anywhere: narration is streamed and never persisted
 * (`docs/design/goal-and-planner-flow.md` decision 14), so without these two the structure
 * of a planner conversation would survive nothing — not a reload, not a restart. Decision
 * 16 is the rule they implement: round boundaries come from records, so a refresh keeps
 * the shape of what happened even when the words are gone.
 *
 * They follow `attempt.*`'s pairing exactly, including "at least one, not exactly one" in
 * principle — a `settled` with `priorStatus: "running"` is the first and only one a round
 * gets today, because `settleRound` is guarded to `running` and nothing refines an
 * `uncertain` round. Both are host-originated, like the attempt pair: a round's beginning
 * is written before any credential for it exists, and its end is written by the supervisor
 * or the startup sweep, neither of which presents a round credential. So the three
 * caller-authority columns are null and the round is the `subjectId`. Neither carries an
 * outbox request, for `attempt.*`'s reason.
 *
 * **`plan.round.steered` is the odd one out: it is the only event here that records
 * something an agent *said*, and it carries none of it.** A steer is the goal agent
 * injecting a directive into a live round's session. Neither driver's narration, as bit
 * reduces it, can show that it happened — Claude Code's steer is a `command_lifecycle` frame
 * plus a second `system/init`, which maps to `opaque` (DECISIONS.md §24.1, consequence 6). So without this event a round whose
 * framing changed mid-flight would read as having answered the question it opened with,
 * and its disposition would be attributed to a prompt that had been superseded.
 *
 * The payload carries the round, the goal, the delivery urgency and the derived message
 * id — and **never the directive text**. The text is the operator's and the agent's
 * business, this build stores no conversation (decision 15), and a log that kept the one
 * sentence that steered a round while storing none of the conversation around it would be
 * the most misleading possible half of the record.
 *
 * It is **not** half of a pair. A round may be steered any number of times or not at all,
 * and nothing answers a steer: what answers it is the round's own `plan.round.settled`.
 * Unlike the three pairs above it carries a `callerScope` — the goal agent's,
 * `<targetId>/goal/<goalId>` — because a steer is the one round-related mutation an
 * authenticated agent causes rather than the host.
 *
 * What is *not* here: the round's disposition. `plan.round.settled` carries the
 * disposition the round had recorded, if any, as a fact about the row — but a round
 * recording one is the planner's own write and gets no event of its own in this build.
 */
export const EventKind = Schema.Literals([
  /*
   * A worker recorded an asset. Written by `record_asset`, its payload names besides the
   * asset where it hangs in the surface tree (`node`, a node path) and, when the call
   * declared an operation on it, that operation as bit keeps it:
   * `operation: { protocol, key, node }` (surface tree ST1; review 1, N5). Two events have
   * neither: one written before those existed, and the one an observation writes for an
   * asset its links name for the first time — that payload carries `observationId`, and
   * where the observation is recorded is the observation's own rows.
   */
  "asset.recorded",
  /**
   * An asset the scope importer read off a program page (D14).
   *
   * Its own kind rather than an `asset.recorded` with null authority columns, because the
   * two record different facts and a reader has to tell them apart: `asset.recorded`
   * answers "which attempt found this", and this one answers "which page it was read
   * off". Collapsing them would make the attempt columns' absence the only signal, which
   * is the same conflation `asset_imports` exists instead of a nullable `intent_id` to
   * avoid.
   *
   * `callerScope` is `<targetId>/operator` and both `intentId` and `attemptId` are null —
   * an honest absence, not a gap: the importer finishes before any goal exists.
   */
  "asset.imported",
  "intent.added",
  "observation.recorded",
  /*
   * A worker moved its observation to another node of the surface tree (round ptree):
   * `observationId`, `from` (the node it was on, or null) and `to`, by path. Under the
   * worker's caller scope; nothing about the observation but its placement changed.
   */
  "observation.moved",
  "attempt.started",
  "attempt.settled",
  "goal.added",
  "goal.ended",
  /*
   * The operator pausing or resuming a goal (goal-loop slice 2): paused starts no new
   * planner round and no new attempt. Host-originated, subject the goal.
   */
  "goal.paused",
  "goal.resumed",
  /*
   * A save of the target's goal defaults: a settings record, so the subject is the target,
   * never a goal. The payload names the version written and the sections that changed.
   */
  "goal.defaults.saved",
  "intent.abandoned",
  "intent.released",
  "plan.round.started",
  "plan.round.settled",
  "plan.round.steered",
  /*
   * A steer held for a round's main agent while its challengers run (goal-loop slice 4a,
   * fix 2), and one that never reached it.
   *
   * `queued` is written with the steer's `round_steers` row and the receipt, in one
   * transaction, and claims nothing was redirected yet: `plan.round.steered` follows only
   * when the main agent actually takes it. `not_delivered` is written when the round ends
   * with it still queued, or by the startup sweep, and carries the reason and the directive
   * — the one place a directive is in the log, because an operator told a steer was lost
   * has to know which. Both carry the goal agent's caller scope, so they reach the goal's
   * conversation, and the round as subject, so they sit under the round.
   */
  "plan.round.steer.queued",
  "plan.round.steer.not_delivered",
  /*
   * The two channels between the operator and the planner (goal-loop slice 4b).
   *
   * `plan.question.asked` is a main agent's `ask_operator` (round caller scope, subject the
   * question); `answered` is the goal agent's `answer_planner_question` (goal caller scope,
   * so it reaches the goal chat); `reopened` is the operator's Reopen on Overview (operator
   * scope), and `dismissed` their Dismiss there (round uata: an open question that became
   * moot is withdrawn). `plan.note.sent` is the goal agent's `send_planner_note` (goal caller scope,
   * subject the note), and `plan.note.resolved` a main agent's `resolve_planner_note`.
   * Every one carries the goal id in its payload.
   */
  "plan.question.asked",
  "plan.question.answered",
  "plan.question.reopened",
  "plan.question.dismissed",
  "plan.note.sent",
  "plan.note.resolved",
  /**
   * The order a goal's waiting intents start in, as a round's main agent set it with
   * `set_intent_order` (round intentorder): the subject is the goal, the payload the whole
   * list and its reason. An empty list cleared it.
   */
  "plan.order.set",
  /*
   * The scope, authored and labelled.
   *
   * Six kinds and not two, because the six are what an operator reading the log needs to
   * tell apart: adding an entry and removing one are different decisions, and a hand
   * label on a host reaches further than one on a single asset. Every one of them carries
   * `callerScope` of `<targetId>/operator` — these are the only scope writes there are,
   * and no agent can produce one.
   *
   * A cleared label is its own kind rather than a `scope.host.labelled` carrying a null
   * state. Both label tables hold current state and the history is here, so "the operator
   * withdrew their label" has to be a recorded fact rather than the absence of one.
   */
  "scope.entry.added",
  "scope.entry.removed",
  "scope.host.labelled",
  "scope.host.label.cleared",
  "scope.asset.labelled",
  "scope.asset.label.cleared",
  /**
   * A continuation this server owes a session whose process is gone (S7).
   *
   * **The one kind here whose whole purpose is to explain an outbox row.** Every other
   * event records a change to the graph; this one records a *decision to dispatch a turn
   * later*, and it exists because `outbox.caused_by_event_id` is a real foreign key: an
   * obligation with no event behind it would be an obligation nobody can explain.
   *
   * Written by the startup sweep, after every non-terminal run has been terminalized and
   * never before — the ordering S7.1 asks for. The payload names the surface (an attempt,
   * an importer conversation, a goal conversation), the subject, the harness session the
   * answer came from, what the harness said about it (`abandoned`), and the chain key the
   * continuation cap counts on. Host-originated, so the three caller-authority columns are
   * null and the subject is the attempt, import or goal.
   *
   * It is **not** a claim that anything was continued. The outbox row is what says whether
   * it was dispatched, and its `last_error` is what says why it was not.
   */
  "agent.continuation.requested",
  /*
   * A target's facts (findings loop F2), the operator's, under `<targetId>/operator`: a
   * fact written, an approved one edited (with the wording before) or retired. Each names
   * the facts revision it produced. One the goal agent saved from the operator's message
   * (round savepause1) is written under its session, with `words`: the operator's own.
   *
   * Three more are in logs written before agents stopped saving facts (surface tree
   * ST3b-2) and are written no more: `fact.saved` (an agent's `register_fact`),
   * `fact.approved` and `fact.declined` (the operator's answer to one, the decline with its
   * reason). A reader still renders them: `liveTranscript.ts`.
   */
  "fact.written",
  "fact.edited",
  "fact.retired",
  /*
   * Surface tree ST4: the operator moved a fact to another node (`nodePath`, `from`) or kept
   * one a check contradicted as it reads (`fact.kept`), and a `fact_check` attempt that
   * ended disagreeing marked its fact (`fact.contradicted`: `attemptId`, `intentId`,
   * `reason`). Each with the `body` and the `revision` it produced.
   */
  "fact.moved",
  "fact.kept",
  "fact.contradicted",
  "fact.contradiction_withdrawn",
  /*
   * Surface tree ST4: the operator let one goal read another's observations
   * (`goal.reads.linked`) or stopped it (`goal.reads.unlinked`), under the reader goal:
   * `readerGoalId`, `sourceGoalId`.
   */
  "goal.reads.linked",
  "goal.reads.unlinked",
  /*
   * The operator's corrections to the surface tree (surface tree ST1), under
   * `<targetId>/operator`: path segments merged into one template (`merged`, `into`), and
   * raw segments taken back out of one (`template`, `segments`, `into`).
   *
   * **The paths in the payload are the record.** Each names nodes by their paths as they
   * stood when the change was made, and a path can be read long after. The subject — the
   * template node's id, also `nodeId` in the payload — is only a pointer to the node as it
   * was then: a later merge or split may delete that node, so nothing should resolve it and
   * expect a row (ST1 review 1, N2).
   */
  "surface.merged",
  "surface.split",
  /*
   * The operator took one observation's part in one way in back (round contexts3), under
   * `<targetId>/operator`: the subject is the observation, and the payload names the way in
   * (`wayIn`), what it led to (`reached`, `reachedId`) and the reason. A new connection
   * has no event of its own: `observation.recorded` is the record of it.
   */
  "connection.withdrawn",
  /*
   * What agents may do with a service or files reached through an in-scope host was set
   * (round contexts4): by the operator under `<targetId>/operator`, or by the goal agent on
   * their word, with its goal and session in the payload. The subject is the service, or the
   * target for the target's own option.
   */
  "permission.set",
  /*
   * A target's constraints (surface tree ST3b-2). `constraint.proposed` is a worker's
   * `propose_constraint` and `constraint.judged` its goal's butler's `judge_constraint`
   * (each under its own caller scope, subject the constraint). The other seven are the
   * operator's, under `<targetId>/operator`: one written, one that waited approved (with the
   * worker's wording when the operator changed it) or rejected (with the reason), an
   * approved one edited, moved (`from`), retired, and one deleted. Every one that changed
   * what agents are given names the constraint revision it produced.
   */
  "constraint.proposed",
  "constraint.judged",
  "constraint.written",
  "constraint.approved",
  "constraint.rejected",
  "constraint.edited",
  "constraint.moved",
  "constraint.retired",
  "constraint.deleted",
]);
export type EventKind = typeof EventKind.Type;

/**
 * One recorded event.
 *
 * The three identities are three separate fields and are never collapsed into one
 * "actor" (§6). `callerScope`, `intentId` and `attemptId` are caller authority and are
 * all absent together for a host-originated mutation — an honest absence rather than a
 * fabricated attempt. `operation` with `operationId` is operation identity, the same pair
 * the command receipt is keyed on, so an event can be matched to the command that wrote
 * it. `subjectId` is domain identity: the row this event is about.
 */
export const RecordedEvent = Schema.Struct({
  eventId: Schema.String,
  sequence: Schema.Int,
  targetId: Schema.String,
  kind: Schema.String,
  /** Decoded JSON. Readers tolerate fields they do not declare; see `unknownField`. */
  payload: Schema.Unknown,
  callerScope: Schema.NullOr(Schema.String),
  intentId: Schema.NullOr(Schema.String),
  attemptId: Schema.NullOr(Schema.String),
  operation: Schema.String,
  operationId: Schema.NullOr(Schema.String),
  subjectId: Schema.String,
  recordedAt: Schema.Finite,
});
export type RecordedEvent = typeof RecordedEvent.Type;

/**
 * What a dispatcher may do about a request whose outcome it cannot establish (§6).
 *
 * Assigning one of these per effect type is a requirement, not a nicety: the four are
 * genuinely different, and a dispatcher with one blanket policy either loses work or
 * repeats something unrepeatable.
 *
 * - `safe_to_retry` — repeating it has no additional effect worth worrying about.
 * - `idempotency_key` — repeat it, under a stable key the receiver honours.
 * - `reconcile_first` — read the external state before deciding whether to repeat.
 * - `do_not_repeat` — the outcome is unknown and must not be guessed at. Persist the
 *   uncertainty and schedule a reconciliation; this does not mean prompt a human.
 */
export const OutboxRecoveryPolicy = Schema.Literals([
  "safe_to_retry",
  "idempotency_key",
  "reconcile_first",
  "do_not_repeat",
]);
export type OutboxRecoveryPolicy = typeof OutboxRecoveryPolicy.Type;

/**
 * The side-effect request types this build enqueues.
 *
 * Three, and the shortfall is deliberate. §18's accepted entries are what makes each one a
 * real obligation rather than a decorative row: `asset.enrich` is "deterministic asset
 * enrichment with explicit policy", and `notification.deliver` is the notification
 * subsystem, which §18 says to build "using the existing transactional outbox".
 *
 * **Adding an intent writes no request, and that is the honest answer.** A new intent
 * implies no action outside this database — the queue of intents *is* the database (§4's
 * atomic claim), not the outbox — so inventing one would make the mechanism look more
 * exercised than it is. A mutation that was obliged to write an outbox row would be a
 * design error, and this is what proves it is not.
 *
 * `agent.continue` is the third and the first one anything dispatches (S7). A continuation
 * is a *prompt into a model*: it costs money, it is visible to an operator, and the thing
 * that owes it is a startup sweep that has just established the process which owned the
 * work is gone. That is precisely a durable side-effect request — committed with the event
 * explaining it, dispatched afterwards by something that may itself die mid-way — which is
 * what the outbox is for and why S7.4 says this is where its dispatcher goes.
 */
export const OutboxRequestType = Schema.Literals([
  "asset.enrich",
  "notification.deliver",
  "agent.continue",
]);
export type OutboxRequestType = typeof OutboxRequestType.Type;

/**
 * The recovery policy each request type carries, declared once.
 *
 * `asset.enrich` is `safe_to_retry` because enrichment is a read of external state —
 * resolving a name, fingerprinting a service — and doing it twice costs one extra lookup.
 *
 * `notification.deliver` is `reconcile_first` rather than `safe_to_retry`. A notification
 * is visible to a person, and a crash between sending and recording the send leaves it
 * genuinely unknown whether it arrived; the right move is to read the channel before
 * repeating, not to repeat and hope. It is not `idempotency_key` because no receiver is
 * wired, and claiming a key the other side honours would be a claim about a system that
 * does not exist here yet.
 *
 * `agent.continue` is `reconcile_first`, and it is the type that makes the distinction earn
 * its keep. A continuation whose outcome we lost must not be repeated on the strength of a
 * `pending` row: the turn may be running, the attempt may already have been replaced, and
 * repeating would spend a model call and could put two workers on one slice. So the
 * dispatcher reads the state before it acts — which is the same read that decided to
 * enqueue the row — and a row it cannot establish the state for is left alone rather than
 * sent again. It is not `safe_to_retry` because a model call is not free, and not
 * `do_not_repeat` because the state genuinely can be read.
 */
export const OUTBOX_RECOVERY_POLICIES = {
  "asset.enrich": "safe_to_retry",
  "notification.deliver": "reconcile_first",
  "agent.continue": "reconcile_first",
} as const satisfies Record<OutboxRequestType, OutboxRecoveryPolicy>;

/**
 * The delivery states an outbox row can hold.
 *
 * Sprint 02 wrote only `pending` and nothing moved it. S7's continuation dispatcher moves
 * `agent.continue` rows through all five: `in_flight` under a lease while it is being
 * dispatched, `succeeded` for a continuation the surface accepted, `failed` for one it
 * refused, and `cancelled` for one this server decided not to send at all — the operator
 * switched continuation off, or the chain had already been continued as often as the cap
 * allows. The other two types are still only ever `pending`.
 */
export const OutboxStatus = Schema.Literals([
  "pending",
  "in_flight",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OutboxStatus = typeof OutboxStatus.Type;

/**
 * One queued side-effect request as stored.
 *
 * The execution metadata is declared because §6 requires it and because a dispatcher that
 * had to add a lease column later would have to rebuild the table. In this sprint every
 * row is `pending` with `attempts: 0` and no lease: claiming, leasing, retry scheduling
 * and delivery state are Sprint 03.
 */
export const OutboxEntry = Schema.Struct({
  outboxId: Schema.String,
  sequence: Schema.Int,
  targetId: Schema.String,
  requestType: Schema.String,
  payload: Schema.Unknown,
  recoveryPolicy: Schema.String,
  /** The event that made this obligation exist. Never absent. */
  causedByEventId: Schema.String,
  status: Schema.String,
  attempts: Schema.Int,
  leaseOwner: Schema.NullOr(Schema.String),
  leaseExpiresAt: Schema.NullOr(Schema.Finite),
  nextAttemptAt: Schema.NullOr(Schema.Finite),
  lastError: Schema.NullOr(Schema.String),
  enqueuedAt: Schema.Finite,
  completedAt: Schema.NullOr(Schema.Finite),
});
export type OutboxEntry = typeof OutboxEntry.Type;
