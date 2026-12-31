/**
 * The live transcript: the thinnest event consumer, plus what is happening right now.
 *
 * `@bit/contracts`'s `live.ts` is the contract and says what the two channels promise. This
 * is the half that produces them, and what is worth reading here is the mechanism of the
 * record channel, because that is the part Day 7's reconnect is built on.
 *
 * ## The record channel: ordered reads behind a cursor, never a pushed payload
 *
 * DECISIONS.md §8, accepted 2026-10-17: "Consumers read committed events from SQLite in
 * ascending sequence order after their cursor. PubSub carries an advisory wake-up, not the
 * authoritative event payload or delivery guarantee." That is implemented literally:
 *
 * - The only source of a record item is `ObservationStore.eventsAfter(cursor, limit)`,
 *   which is `WHERE sequence > ? ORDER BY sequence LIMIT ?`. Nothing is ever delivered
 *   from a notification, so there is no payload on a bus that could disagree with what
 *   committed.
 * - The cursor advances to the last sequence actually read, and only after that page has
 *   been handed to the stream. A connection that dies mid-page leaves the client's cursor
 *   at the last item it *received*, which is what the next connection resumes after.
 * - **Commit order is not publication order, and this is the fix for that.** A notification
 *   bus can coalesce or lose wake-ups; an ordered read of a committed table cannot. §8
 *   names ScopeWeaver's cursorless SSE broadcaster as the thing to avoid, and the property
 *   it lacks is exactly this one.
 *
 * ### The wake-up is a bounded sweep, and that is the whole of it
 *
 * There is no advisory PubSub signal here. A caught-up reader sleeps {@link LIVE_SWEEP} and
 * reads again — §8's "bounded periodic reconciliation sweep", which it requires, rather
 * than the wake-up, which it describes as advisory and therefore optional. The trade is
 * named rather than implied: latency on the record channel is up to one sweep interval,
 * and in exchange **correctness does not depend on any notification arriving**. Adding a
 * signal later can only shorten the wait; it cannot be what makes this correct, and a
 * version that depended on one would have been the version where a missed wake-up stranded
 * a committed observation until the next page-load.
 *
 * This is also why a crash between commit and notification cannot lose anything: there is
 * nothing to notify. The next read sees the row.
 *
 * ### The replay budget, and why "no cursor" does not mean "from now"
 *
 * A client with no cursor is answered from {@link LIVE_REPLAY_BUDGET} events back, not from
 * the beginning and not from the end. Not from the beginning because a target with months
 * of history would push its whole log down one SSE connection to draw one screen. Not from
 * the end, because the operator who has just pressed Start wants to see the run they
 * started, and `attempt.started` is already committed by the time the browser opens this
 * stream — a stream that began "now" would reliably miss the first item of every run.
 *
 * What it skips, it says it skipped, in the opening frame. §8 calls these "UI reconnect
 * cursors and replay budgets" and is explicit that they "are not durable business-consumer
 * acknowledgements": nothing here advances a stored cursor, writes a receipt, or marks an
 * event processed. The cursor is a *position in a durable log* that the client carries, not
 * an acknowledgement this server remembers.
 *
 * ## The activity channel: in-process, lossy, and labelled as such
 *
 * One in-process bus, {@link RunNarrations} (`PubSub.sliding`), merged in beside the record
 * channel: what the harness is saying. `run/narration.ts` records why this is not written
 * to the event log and what that costs. (It had a second until 2026-11-06: the policy
 * gate's denials, removed with the gate at the operator's request.)
 *
 * Every activity item carries `sequence: null`, so no item on this stream claims a position
 * it does not have. An entry dropped by a sliding buffer is gone and nothing reconciles
 * against it, which is the accepted cost of a browser tab being unable to slow a running
 * agent down.
 *
 * ## Attribution is by the keys this process owns
 *
 * Narration is published by the supervisor under the attempt whose session it opened, so a
 * narration item's target is not in question.
 */
import {
  GOAL_RULED_OUT_WORDS,
  LIVE_HEARTBEAT_SECONDS,
  MAX_TRIAGE_DISMISSALS,
  TRIAGE_CAUSE_LABELS,
  TRIAGE_CAUSE_SENTENCES,
  TriageCause,
  CONNECTION_WITHDRAWN_HEADLINE,
  PERMISSION_SET_HEADLINE,
  GOAL_PAUSER_WORDS,
  RECORDED_OPTION_LABELS,
  SURFACE_MERGED_HEADLINE,
  SURFACE_SPLIT_HEADLINE,
  ScopeKind,
  SteerNotDeliveredReason,
  bareAttemptToolName,
  bareRoundToolName,
  bareToolName,
  bitMcpServerName,
  describeScopeEntry,
  RoundStop,
  roundStopHeadline,
  stageWords,
  steerNotDeliveredWords,
  type LiveCursor,
  type LiveFrame,
  type LiveItem,
  type LiveOpened,
  type SubagentView,
} from "@bit/contracts";
import type { RecordedEvent } from "@bit/contracts";
import { inconclusiveReasonWords } from "@bit/contracts";
import {
  CONSTRAINT_NOTICE_SENDER,
  FACT_NOTICE_SENDER,
  PERMISSION_NOTICE_SENDER,
} from "@bit/prompts";
import { Clock, Duration, Effect, Option, Schema, Stream } from "effect";

import {
  goalIdFromScope,
  goalSessionIdFromScope,
  importIdFromScope,
  roundIdFromScope,
} from "../persistence/store";
import {
  truncateNarration,
  truncateReply,
  type MessageEntry,
  type MessagePart,
  type SubagentState,
} from "../harness/agentHarness";
import { pendingQuestionView } from "../harness/questions";
import { historyLine } from "../http/intentViews";
import type {
  NarrationSubject,
  RunNarration,
  RunNarrations,
} from "./narration";

/**
 * How long a caught-up reader waits before reading the event log again.
 *
 * A second, because this is a screen a person is watching and a second is below the
 * threshold at which a UI feels stalled, while still being one `SELECT … WHERE sequence >
 * ?` per connection per second against a local SQLite file with an index on the ordering
 * column. The read takes no write lock, so a worker recording an observation is never
 * waiting on a watcher.
 */
export const LIVE_SWEEP: Duration.Input = "1 second";

/**
 * How long an idle connection goes without sending anything.
 *
 * **Derived from the contract's {@link LIVE_HEARTBEAT_SECONDS} rather than chosen here**,
 * because this number is not only the stream's business: the listener's idle timeout has to
 * be longer than it or a quiet connection is closed before the heartbeat can keep it alive,
 * and a client's patience has to be longer than it or a healthy quiet connection is read as
 * dead. Both of those live elsewhere — `http/controlPlane.ts` and the browser — and all
 * three now derive from one constant so they cannot drift apart. They had: `Bun.serve`'s
 * default `idleTimeout` is ten seconds and this was twenty, so in a browser the transcript
 * simply stopped after ten seconds on a quiet target.
 *
 * The frame it sends is a {@link LiveCursor}, so the keep-alive and the cursor are the same
 * thing rather than two mechanisms to keep in step.
 */
export const LIVE_HEARTBEAT: Duration.Input = Duration.seconds(
  LIVE_HEARTBEAT_SECONDS,
);

/** How many committed events one read takes. One screenful at a time, several times over. */
export const LIVE_PAGE = 200;

/**
 * How far back a connection with no cursor is answered from.
 *
 * Deliberately the same order as {@link LIVE_PAGE}: a client with no position gets roughly
 * one page of history, which covers the run it has just started and the one before it, and
 * learns from the opening frame that anything older was skipped.
 */
export const LIVE_REPLAY_BUDGET = 200;

/* ── Reading a payload ───────────────────────────────────────────────────────── */

/**
 * `payload` arrives as decoded JSON typed `unknown`, on purpose.
 *
 * `event.ts` is explicit that a reader tolerates fields it does not declare rather than
 * failing on an event a later build wrote, so these read defensively instead of decoding
 * against a schema per kind. The cost is that a missing field becomes a blank rather than
 * an error; the alternative is a live transcript that stops at the first event written by
 * a newer server.
 */
const field = (payload: unknown, name: string): unknown =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)[name]
    : undefined;

const text = (payload: unknown, name: string): string => {
  const value = field(payload, name);
  return typeof value === "string" ? value : "";
};

/** Who paused a goal: the operator, or the round's agent, or bit, as the record names. */
const goalPausedBy = (payload: unknown): string => {
  const by = text(payload, "by");
  const agent = (GOAL_PAUSER_WORDS as Readonly<Record<string, string>>)[
    by
  ]?.replace(/^the /u, "its ");
  return agent === undefined
    ? "The goal was paused"
    : `The goal was paused by ${agent}`;
};

/** An agent's own reason for its pause, after the sentence; empty for the operator's. */
const pauseReason = (payload: unknown): string => {
  const reason = text(payload, "reason");
  return reason === "" ? "" : ` Its reason: ${reason}`;
};

/** A set option as the pages write it; undefined for one that is no option. */
const optionLabel = (option: string): string | undefined =>
  (RECORDED_OPTION_LABELS as Readonly<Record<string, string>>)[option];

const count = (payload: unknown, name: string): number => {
  const value = field(payload, name);
  return typeof value === "number" ? value : 0;
};

/** A payload field that is a list of strings; anything else in it is left out. */
const texts = (payload: unknown, name: string): readonly string[] => {
  const value = field(payload, name);
  return Array.isArray(value)
    ? value.filter((each): each is string => typeof each === "string")
    : [];
};

/**
 * Whether a write record says it changed something.
 *
 * `false` only when the payload says `false`. `asset.imported` has always carried the
 * field; `scope.entry.added` carries it from the slice that began writing a record for a
 * no-op add (the importer conversation design, S5.1), and every one written before that
 * was a real addition — so a missing field reads as `true`, not as unknown.
 */
const created = (payload: unknown): boolean =>
  field(payload, "created") !== false;

const isScopeKind = Schema.is(ScopeKind);

/**
 * An entry in the words every other surface uses for it: the effect, the kind, and what it
 * covers from `describeScopeEntry` — the same sentence the importer's own tool result and
 * the Scope tab carry, so a receipt cannot describe the entry differently from either.
 */
const entryPhrase = (payload: unknown): string => {
  const kind = text(payload, "kind");
  const value = text(payload, "value");
  const covers = isScopeKind(kind)
    ? describeScopeEntry({ kind, value })
    : value;
  return `${text(payload, "effect")} · ${kind} · ${covers}`;
};

/* ── Projecting the record ───────────────────────────────────────────────────── */

/**
 * The event kinds whose subject *is* the attempt they are about.
 *
 * Exactly the two `appendAttemptEvent` writes. Named as a set rather than inlined in a
 * condition so that adding a third host-originated attempt event is one edit in one place,
 * and so the narrowness is visible: every other kind takes its attempt from caller
 * authority or has none.
 */
const ATTEMPT_SUBJECT_KINDS: ReadonlySet<string> = new Set([
  "attempt.started",
  "attempt.settled",
]);

/**
 * The event kinds whose subject *is* the planner round they are about.
 *
 * {@link ATTEMPT_SUBJECT_KINDS}'s counterpart, and narrow for the same reason: these two
 * are the only host-originated round events, both written by `plan/planSupervisor.ts` with
 * no caller authority at all, so the round is the `subject_id`. Every other item that
 * belongs to a round gets it from the **caller scope** instead — `intent.added` from a
 * round's `create_exploration_intent` is a round's write, and its subject is the intent.
 */
const ROUND_SUBJECT_KINDS: ReadonlySet<string> = new Set([
  "plan.round.started",
  "plan.round.settled",
  // A steer's subject is the round too, and this one has a caller scope as well — the goal
  // agent's. So it is the one event that fills both `roundId` (from here) and `goalId`
  // (from the scope), which is exactly what puts it in both chats.
  "plan.round.steered",
  // A steer held for the main agent, and one that never reached it (slice 4a, fix 2):
  // the same two scopes, for the same reason.
  "plan.round.steer.queued",
  "plan.round.steer.not_delivered",
]);

/**
 * How a steer record names its round: "round 3" when the event carries the number, and
 * the round id otherwise (a steer written before fix 2 has none).
 */
const roundPhrase = (event: RecordedEvent): string => {
  const number = (event.payload as { roundNumber?: unknown } | null)
    ?.roundNumber;
  return typeof number === "number"
    ? `round ${String(number)} (${event.subjectId})`
    : `round ${event.subjectId}`;
};

/**
 * How an intent event names its intent: the question when the event carries it, and always
 * the id, because a question can repeat and an id cannot. `subject_id` is the intent for
 * these kinds, so it is the fallback when a payload lacks `intentId`.
 */
const intentPhrase = (event: RecordedEvent): string => {
  const id = text(event.payload, "intentId") || event.subjectId;
  const question = text(event.payload, "question");
  return question === ""
    ? `The intent ${id}`
    : `The intent \u201c${question}\u201d (${id})`;
};

/**
 * One committed event as one transcript item.
 *
 * Pure, exported, and tested on its own: this is where "a recorded observation reads as
 * recorded" is either true or not, and a function that needs a database and a harness to
 * check that would be checked by nobody.
 *
 * **Every event produces exactly one item, including a kind this build has never seen.**
 * An unknown kind becomes `record.other` carrying its real name — it is *not* filtered out,
 * because the record channel's sequence is a contiguous claim and a silently dropped item
 * would leave a gap a client would be right to read as a loss.
 */
/**
 * A goal ending's status as an operator reads it (A8), and the two older spellings rows
 * written before migration `0004` still carry in their event payloads.
 */
const GOAL_ENDING_WORDS: Readonly<Record<string, string>> = {
  completed_met: "Completed · Met",
  completed_not_met: "Completed · Not met",
  ended: "Ended by operator",
  met: "Completed · Met",
  abandoned: "Ended by operator",
};

/** Who recorded an ending, in words. */
const ENDER_WORDS: Readonly<Record<string, string>> = {
  operator: "the operator",
  planner: "the planner",
  goal_agent: "the goal agent",
};

/** Who saved a fact while agents saved them (`register_fact`), as a sentence starts. */
const FACT_SAVER_WORDS: Readonly<Record<string, string>> = {
  worker: "A worker",
  main: "The planner",
  challenger: "A challenger",
  goal: "The goal agent",
};

/**
 * Who wrote a fact or a constraint, as its line starts, and the operator's words it was
 * saved from when the goal agent wrote it for them (round savepause1).
 */
const writtenBy = (event: RecordedEvent) => {
  const words = text(event.payload, "words");
  return words === ""
    ? { writer: "The operator wrote", heard: "" }
    : {
        writer: "The goal agent saved, on the operator's word,",
        heard: ` Their words: “${words}”`,
      };
};

export const projectEvent = (event: RecordedEvent): LiveItem => {
  const base = {
    _tag: "item" as const,
    // The store's own event id, prefixed. Stable across connections and across a restart,
    // which is what makes re-reading a range invisible to the operator.
    id: `record:${event.eventId}`,
    origin: "record" as const,
    sequence: event.sequence,
    at: event.recordedAt,
    /**
     * Which attempt this item is **about** — not whose authority wrote it.
     *
     * The two are different columns and `store.ts` keeps them apart on purpose: for a
     * worker's mutation the attempt is the caller, so `attempt_id` is it. For
     * `attempt.started` and `attempt.settled` the three caller-authority columns are all
     * `null` — both are host-originated, written before any credential for that attempt
     * exists or by the sweep that reconciled it — and the attempt is the event's
     * `subject_id`.
     *
     * So the subject is read **only for those two kinds**, by name, and not as a general
     * fallback. A general fallback looked harmless and was not: `subject_id` is domain
     * identity, so for a host-added intent it holds the *intent* id, and falling back would
     * have put an intent id in a field every reader takes to be an attempt — a filter for
     * one run would match an item that has nothing to do with it. Narrow and explicit is
     * the only version that cannot do that.
     *
     * Reading `attempt_id` alone was also wrong, in the other direction: it showed a run's
     * own beginning and end with no attempt on them, which are the two items a reader
     * filtering by attempt most wants. Observed on a live server: `attempt.started` arrived
     * as `"attemptId": null`.
     */
    attemptId: ATTEMPT_SUBJECT_KINDS.has(event.kind)
      ? event.subjectId
      : event.attemptId,
    /**
     * Which planner round this item belongs to, read the two ways a round can own an event.
     *
     * The subject for the round's own two records, and the **caller scope** for everything
     * a round wrote — which is the half that matters, because an `intent.added` the planner
     * committed carries the intent as its subject and says nothing about the round in its
     * payload. `roundIdFromScope` is `callerScopeOf`'s inverse and lives beside it, so the
     * `<targetId>/round/<roundId>` format has one home.
     *
     * Deliberately **not** inferred from anything else. An operator-added intent and a
     * planner-added one differ in exactly this column, and guessing from, say, the goal
     * would file a hand-written intent under whichever round happened to be open.
     */
    roundId:
      roundIdFromScope(event.callerScope) ??
      (ROUND_SUBJECT_KINDS.has(event.kind) ? event.subjectId : null),
    /**
     * Which goal's **conversation** this item belongs to, from the caller scope only.
     *
     * No subject fallback, deliberately, and the asymmetry with `roundId` above is the
     * point: `goal.added` and `goal.ended` carry the goal as their subject, and an operator
     * creating or ending a goal through the browser is not the goal agent talking. Reading
     * the subject here would put every hand-made goal change into a conversation nobody
     * had. What this field means is "the goal agent wrote this", and the scope is the only
     * thing that says so.
     */
    goalId: goalIdFromScope(event.callerScope) ?? null,
    /** The goal-agent session that wrote it (slice 6a), from the same scope. */
    ...goalSessionOf(event.callerScope),
    /**
     * Which import's **conversation** this item belongs to, from the caller scope only —
     * `goalId`'s rule above, for the same reason.
     *
     * `<targetId>/import/<importId>` is the importer's scope, and only the importer writes
     * under it, so this is set on exactly the records it wrote: its `scope.entry.added`
     * and `asset.imported`. The same two kinds written from the Scope tab carry
     * `<targetId>/operator` and get null, which is what keeps an operator's own typing out
     * of an importer's chat. No subject fallback: an entry's subject is the entry, and it
     * says nothing about who wrote it.
     */
    importId: importIdFromScope(event.callerScope) ?? null,
    tool: null,
    // Null together with `tool`, always: a committed event is not a tool call, and the
    // record channel never names one.
    toolName: null,
    input: null,
    output: null,
    callId: null,
  };

  /**
   * A result's check that came to nothing: the row's own sentence says who dismissed the
   * observation it rested on, and the rest says what that is not — the triager's verdict
   * on the result, or one of the worker's three.
   */
  const voidedResult = (): LiveItem => ({
    ...base,
    kind: "triage.voided",
    headline: "Result check voided",
    body: `${text(event.payload, "reason")} That is not the triager's verdict on the result, and it counts as none of the worker's ${String(MAX_TRIAGE_DISMISSALS)} dismissals. Nothing was recorded; the attempt carries on.`,
    outcome: null,
  });
  switch (event.kind) {
    case "attempt.started":
      return {
        ...base,
        kind: "run.started",
        headline: "Run started",
        body: `On ${text(event.payload, "providerId")}/${text(event.payload, "modelId")}, under intent ${text(event.payload, "intentId")}.`,
        outcome: null,
      };
    case "attempt.settled": {
      const status = text(event.payload, "status");
      const settledBy = text(event.payload, "settledBy");
      return {
        ...base,
        kind: "run.settled",
        headline: "Run settled",
        // `settledBy` is carried into the sentence because the two writers of this event
        // mean different things — a supervisor that watched the run, or a sweep that found
        // the row afterwards — and `store.ts` records that distinction on purpose.
        body:
          settledBy === ""
            ? `The attempt ended as ${status}.`
            : `The attempt ended as ${status}, settled by ${settledBy}.`,
        outcome: status === "" ? null : status,
      };
    }
    case "observation.recorded": {
      const untested = count(event.payload, "untestedDimensionCount");
      const claim = text(event.payload, "testedClaim");
      const reason = inconclusiveReasonWords(
        field(event.payload, "inconclusiveReason"),
      );
      return {
        ...base,
        kind: "observation.recorded",
        headline: "Observation recorded",
        // The untested tail is said here rather than left for a later screen, because an
        // observation that names what it did *not* cover is the whole reason a negative
        // result is worth as much as a positive one.
        body: [
          claim,
          // Why an inconclusive one is inconclusive (findings loop F1), beside its chip.
          ...(reason === undefined ? [] : [`(Inconclusive: ${reason}.)`]),
          ...(untested === 0
            ? []
            : [
                `(${untested} dimension${untested === 1 ? "" : "s"} left untested.)`,
              ]),
        ].join(" "),
        outcome: text(event.payload, "outcome") || null,
      };
    }
    case "asset.recorded":
      return {
        ...base,
        kind: "asset.recorded",
        headline: "Asset recorded",
        body: `${text(event.payload, "kind")} ${text(event.payload, "identity")}`.trim(),
        // `created: false` means the asset was already known and this was a second sighting
        // of it, which is a different fact from a new asset and must not read as one.
        outcome: field(event.payload, "created") === true ? "new" : "known",
      };
    case "scope.entry.added": {
      const entryId = text(event.payload, "entryId") || event.subjectId;
      const phrase = entryPhrase(event.payload);
      /*
       * The receipt a chat folds the `add_scope_entry` call into, so the sentence is the
       * one D3 draws: `entry <id> created`, then what the entry covers.
       *
       * A no-op add has a record too (`store.ts`'s `addScopeEntry` says why) and must not
       * read as an addition: it names the entry that was already there and says nothing
       * changed. `outcome` carries the same distinction in `asset.recorded`'s words, so a
       * reader filtering for what an import actually added has a field to filter on rather
       * than a sentence to parse.
       */
      const isNew = created(event.payload);
      return {
        ...base,
        kind: "scope.entry.added",
        // What the `add_scope_entry` call's result names as `entry_id`; see `writeId`.
        ...(entryId === "" ? {} : { writeId: entryId }),
        headline: text(event.payload, "value"),
        body: isNew
          ? `entry ${entryId} created · ${phrase}`
          : `already in scope as entry ${entryId} · ${phrase} · nothing changed`,
        outcome: isNew ? "new" : "known",
      };
    }
    case "asset.imported": {
      const identity = text(event.payload, "identity");
      const page = text(event.payload, "sourceUrl");
      // Read off which page, because that is the fact this kind exists to record rather
      // than `asset.recorded` (`event.ts`). `created: false` is a host the estate already
      // held — a worker found it, or an earlier import did — and this import is now a
      // second provenance row on it; it must not read as a new asset.
      const isNew = created(event.payload);
      const from = page === "" ? "" : ` · read off ${page}`;
      return {
        ...base,
        kind: "asset.imported",
        // The `operation_id` the `record_imported_asset` call was sent with; see `writeId`.
        ...(event.operationId === null ? {} : { writeId: event.operationId }),
        headline: identity,
        body: isNew
          ? `${identity} recorded as a new ${text(event.payload, "kind")} asset${from}`
          : `${identity} was already on the estate; this import is recorded against it${from}`,
        outcome: isNew ? "new" : "known",
      };
    }
    case "intent.added":
      return {
        ...base,
        kind: "intent.added",
        headline: "Intent added",
        body: text(event.payload, "question"),
        outcome: null,
      };
    case "goal.added":
      return {
        ...base,
        kind: "goal.added",
        headline: "Goal added",
        // The goal's title, which is the goal. Events written before `0004` carry the
        // objective as `description`, so that is read when there is no title.
        body:
          text(event.payload, "title") || text(event.payload, "description"),
        outcome: null,
      };
    case "goal.ended": {
      const status = text(event.payload, "status");
      const endedBy = text(event.payload, "endedBy");
      const reason = text(event.payload, "reason");
      // Who is in the sentence for the reason `attempt.settled` carries `settledBy`: a
      // person ending a goal and the planner concluding it are different facts. The
      // reason follows when there is one, and an ending with none says nothing rather
      // than a placeholder.
      // A planner's ruled-out close says so (round goaldef): it is Not met with a basis,
      // not the streak of rounds that found nothing new.
      const ruledOut =
        text(field(event.payload, "basis"), "kind") === "ruled_out";
      const words = ruledOut
        ? GOAL_RULED_OUT_WORDS
        : (GOAL_ENDING_WORDS[status] ?? status);
      const by = ENDER_WORDS[endedBy] ?? endedBy;
      // "Ended by operator" already says who; anything else names who recorded it.
      const sentence =
        endedBy === "" ||
        (words === GOAL_ENDING_WORDS["ended"] && endedBy === "operator")
          ? `The goal was recorded as ${words}.`
          : `The goal was recorded as ${words}, by ${by}.`;
      return {
        ...base,
        kind: "goal.ended",
        headline: "Goal ended",
        body: reason === "" ? sentence : `${sentence} ${reason}`,
        // The chip beside it shows this, so it is the status's words, not its id.
        outcome: status === "" ? null : words,
      };
    }
    case "intent.abandoned": {
      const reason = text(event.payload, "reason");
      // As `goal.ended` does: the act, then the operator's reason when there is one. It
      // has no attempt, and `subject_id` is the intent, so the item borrows none.
      const sentence = `${intentPhrase(event)} was abandoned.`;
      return {
        ...base,
        kind: "intent.abandoned",
        headline: "Intent abandoned",
        body: reason === "" ? sentence : `${sentence} ${reason}`,
        outcome: null,
      };
    }
    case "plan.round.started": {
      const budget = count(event.payload, "budget");
      // The round id is in the sentence because there is no field for it: `LiveItem` has
      // one domain handle, `attemptId`, and a round is not an attempt. The alternative was
      // a `roundId` on the contract, which would be designing the planner screen's filter
      // one slice before that screen exists.
      return {
        ...base,
        kind: "plan.round.started",
        headline: "Planner round started",
        body: `Round ${event.subjectId} opened on goal ${text(event.payload, "goalId")}, with a budget of ${String(budget)} intent${budget === 1 ? "" : "s"}.`,
        outcome: null,
      };
    }
    case "plan.round.settled": {
      const status = text(event.payload, "status");
      const settledBy = text(event.payload, "settledBy");
      const disposition = text(event.payload, "disposition");
      // Three facts and they are different facts, which is why all three are in the
      // sentence. The status says whether *execution* finished and how; the disposition
      // says what the planner concluded, and its absence is the ordinary case for an
      // interrupted or uncertain round rather than an error; `settledBy` says how much is
      // known, as it does on `run.settled`.
      const sentence =
        settledBy === ""
          ? `Round ${event.subjectId} ended as ${status}.`
          : `Round ${event.subjectId} ended as ${status}, settled by ${settledBy}.`;
      // Refused by a filter or its model (round fallback1): who and why, in place of the
      // disposition it never got.
      const { stopped, notChecked } = (event.payload ?? {}) as {
        stopped?: unknown;
        notChecked?: unknown;
      };
      const stop = Option.getOrUndefined(
        Schema.decodeUnknownOption(RoundStop)(stopped),
      );
      if (stop !== undefined)
        return {
          ...base,
          kind: "plan.round.settled",
          headline: `Planner round: ${roundStopHeadline(stop).toLowerCase()}`,
          body: `Round ${event.subjectId}'s ${stageWords(stop)} was refused: ${stop.words}`,
          outcome: status === "" ? null : status,
        };
      return {
        ...base,
        kind: "plan.round.settled",
        headline: "Planner round settled",
        body:
          disposition === ""
            ? `${sentence} It recorded no disposition.`
            : disposition === "goal_paused"
              ? `${sentence} It recorded a pause of the goal.${notChecked === true ? " Whether its main agent was refused anything could not be checked." : ""}`
              : `${sentence} It concluded ${disposition}.${notChecked === true ? " Whether its main agent was refused anything could not be checked." : ""}`,
        outcome: status === "" ? null : status,
      };
    }
    case "plan.round.steered": {
      const urgency = text(event.payload, "urgency");
      const queued = (event.payload as { queued?: unknown } | null)?.queued;
      const via = text(event.payload, "via");
      const round = roundPhrase(event);
      /*
       * What a steer says on a screen, and what it deliberately cannot say.
       *
       * **No directive text, because the event carries none** (`event.ts`): the
       * conversation that produced it is not stored. What the item gives a reader is the
       * fact and the timing. A steer that was queued while the challengers ran (fix 2)
       * says so — it reached the main agent in its opening, or as soon as it was prompted —
       * rather than the generic "queued behind the work in flight", which describes a steer
       * into a working main agent.
       */
      const timing =
        queued === true
          ? via === "late"
            ? "It was queued while the round's challengers ran and reached the main agent as soon as it was prompted."
            : "It was queued while the round's challengers ran and reached the main agent in its opening."
          : urgency === "preemptive"
            ? "It was delivered pre-emptively, so work in flight was cut short."
            : "It was queued behind the work already in flight.";
      return {
        ...base,
        kind: "plan.round.steered",
        headline: "Planner round steered",
        body:
          queued === true
            ? `The goal agent steered ${round}. ${timing} Its words are kept with the round's steers; what the round does next is below.`
            : `The goal agent steered ${round}. ${timing} A directive steered straight into a working main agent is not stored; what the round does next is below.`,
        outcome: null,
      };
    }
    case "plan.round.steer.queued": {
      const round = roundPhrase(event);
      return {
        ...base,
        kind: "plan.round.steer.queued",
        headline: "Steer queued",
        body: `The goal agent's steer is queued for the main agent of ${round}, whose challengers are running. It reaches the main agent only if the round gets that far; if it does not, this conversation says so.`,
        outcome: null,
      };
    }
    case "plan.round.steer.not_delivered": {
      const round = roundPhrase(event);
      const reason = text(event.payload, "reason");
      const directive = text(event.payload, "directive");
      const why = Schema.is(SteerNotDeliveredReason)(reason)
        ? steerNotDeliveredWords(reason)
        : reason === ""
          ? "the round ended first"
          : reason;
      return {
        ...base,
        kind: "plan.round.steer.not_delivered",
        headline: "Steer not delivered",
        body: `The goal agent's steer for ${round} was not delivered: ${why}. It said: “${directive}” It was not moved to a later round; send it again if it still matters.`,
        outcome: null,
      };
    }
    case "plan.question.asked": {
      const number = count(event.payload, "number");
      return {
        ...base,
        kind: "plan.question.asked",
        headline: "Question for you",
        body: `The planner asked you question #${String(number)}: “${text(event.payload, "question")}” It holds nothing back; answer it from the goal's Overview.`,
        outcome: null,
      };
    }
    case "plan.question.answered": {
      const number = count(event.payload, "number");
      return {
        ...base,
        kind: "plan.question.answered",
        headline: "Answer recorded",
        body: `The answer to the planner's question #${String(number)} was recorded: “${text(event.payload, "answer")}” Later rounds read it as settled; you can Reopen it on Overview.`,
        outcome: null,
      };
    }
    case "plan.question.reopened": {
      const number = count(event.payload, "number");
      return {
        ...base,
        kind: "plan.question.reopened",
        headline: "Question reopened",
        body: `The planner's question #${String(number)} was reopened; its earlier answer is kept.`,
        outcome: null,
      };
    }
    case "plan.question.dismissed": {
      const number = count(event.payload, "number");
      return {
        ...base,
        kind: "plan.question.dismissed",
        headline: "Question dismissed",
        body: `You dismissed the planner's question #${String(number)}: it is no longer asked, and no answer was recorded.`,
        outcome: null,
      };
    }
    case "plan.note.sent": {
      const number = count(event.payload, "number");
      return {
        ...base,
        kind: "plan.note.sent",
        // What happened, and only that (fix 1, M1): the note's state moves after this record
        // is written, so the chat's card reads it from the goal's channels, never from here.
        headline: `Sent note #${String(number)} to the planner`,
        body: text(event.payload, "text"),
        outcome: null,
      };
    }
    case "plan.note.resolved": {
      const number = count(event.payload, "number");
      const outcome = text(event.payload, "outcome");
      const reason = text(event.payload, "reason");
      // Who acted (ST3c, item 17): the butler's `done`, or its decline, is not the main
      // agent's. A record from before names no one and was the main agent's.
      const who =
        text(event.payload, "by") === "butler"
          ? "The butler"
          : "The main agent";
      const intents =
        (
          (event.payload as { intentIds?: unknown } | null)?.intentIds as
            string[] | undefined
        )?.join(", ") ?? "intents";
      return {
        ...base,
        kind: "plan.note.resolved",
        headline: `Note #${String(number)} ${outcome === "adopted" ? "adopted" : outcome === "done" ? "done" : "declined"}`,
        body:
          outcome === "adopted"
            ? `${who} adopted note #${String(number)} as ${intents}.${reason === "" ? "" : ` ${reason}`}`
            : outcome === "done"
              ? `${who} did note #${String(number)}, through ${intents}.${reason === "" ? "" : ` ${reason}`}`
              : `${who} declined note #${String(number)}: ${reason}`,
        outcome: outcome === "" ? null : outcome,
      };
    }
    case "plan.order.set": {
      const listed = (event.payload as { intentIds?: unknown } | null)
        ?.intentIds;
      const count = Array.isArray(listed) ? listed.length : 0;
      const reason = text(event.payload, "reason");
      return {
        ...base,
        kind: "plan.order.set",
        headline: count === 0 ? "Run order cleared" : "Run order set",
        body:
          count === 0
            ? `The main agent cleared the order: waiting intents start oldest first. ${reason}`
            : `The main agent set which ${count === 1 ? "waiting intent starts" : `${String(count)} waiting intents start`} first: ${reason}`,
        outcome: null,
      };
    }
    case "intent.released": {
      const held = text(event.payload, "attemptStatus");
      const attempt = text(event.payload, "claimedByAttemptId");
      // What the sweep found, in the words the record uses: a claim by an attempt that was
      // never written is a crash between the claim and the row, and a claim by one that
      // had already left `running` is a stale lock. Either way nothing is known to have
      // run under it, which is why the outcome is `open` and never `answered`.
      return {
        ...base,
        kind: "intent.released",
        headline: "Intent released",
        body:
          held === ""
            ? `${intentPhrase(event)} was released: it was claimed by attempt ${attempt}, which was never recorded, so nothing is known to have run. It is open again.`
            : `${intentPhrase(event)} was released: it was still claimed by attempt ${attempt}, which had already ${held === "uncertain" ? "become uncertain" : `settled as ${held}`}. It is open again.`,
        outcome: null,
      };
    }
    case "intent.rejected": {
      const reason = text(event.payload, "reason");
      // A proposal is declined, not rejected (F8b): a side-quest's says so (fix 1, RV-L4).
      const declined = text(event.payload, "from") === "proposed";
      const sideQuest = field(event.payload, "sideQuest") === true;
      const sentence = `${intentPhrase(event)} was ${declined ? "declined" : "rejected"} by ${roundIdFromScope(event.callerScope) !== undefined ? "the main agent, for the operator (YOLO mode)" : "the operator"}.`;
      return {
        ...base,
        kind: "intent.rejected",
        headline: sideQuest
          ? "Side-quest declined"
          : declined
            ? "Proposal declined"
            : "Intent rejected",
        body: reason === "" ? sentence : `${sentence} ${reason}`,
        outcome: null,
      };
    }
    // The worker chain's steps (goal-loop slice 5a), in the Intents tab's history words. A
    // chain that ran no worker and a planner's closure move the status too (slice 5b): the
    // Intents tab and Overview's At a glance re-read on them. The goal agent's worker
    // messages and critical actions (slice 6a) too: the goal chat shows the agent's own as
    // records.
    case "intent.completed":
    case "intent.handoff":
    case "intent.worker_failed":
    case "intent.worker_skipped":
    case "intent.worker_suggested":
    case "intent.chain.paused":
    case "intent.chain.no_result":
    case "intent.chain.refused": // no answer: its workers were refused (round workerfb1)
    case "intent.attempt_checked":
    case "intent.fallback.runs":
    case "intent.fallback.skipped":
    case "intent.chain.start_refused":
    case "intent.chain.none_ran":
    case "intent.chain.triage_pending": // held open by an unchecked positive (F4)
    case "intent.closed_by_planner":
    case "intent.reopened":
    case "intent.approved":
    case "intent.resume_queued": // decided for the operator (round yolo1)
    case "intent.goal_message":
    case "intent.critical_action.requested":
    case "intent.critical_action.settled": {
      const line = historyLine(
        {
          kind: event.kind,
          payload: event.payload,
          recordedAt: event.recordedAt,
          callerScope: event.callerScope,
        },
        () => null,
      );
      /*
       * The id the goal agent's own call is known by (bug-forge C2 fix 1, M1): the
       * `operation_id` its `message_worker` or `request_worker_stop` was sent with. Only on
       * the two records a call writes — a critical action asked for, and a message sent at
       * once. A critical message's delivery after the operator's approval carries the same
       * operation id but no call wrote it (bit did, on Approve once), so it carries none and
       * is never folded into a call: without this, a later call took it by position and its
       * row said "with your approval" while it was still waiting on the operator.
       */
      const writtenByCall =
        event.kind === "intent.critical_action.requested" ||
        (event.kind === "intent.goal_message" &&
          field(event.payload, "critical") !== true);
      const question = text(event.payload, "question");
      return {
        ...base,
        kind: "intent.chain",
        ...(writtenByCall && event.operationId !== null
          ? { writeId: event.operationId }
          : {}),
        // The intent by its question where the event carries it (bug-forge C2 fix 1),
        // its id otherwise: events written before the question was carried.
        headline:
          question === ""
            ? `Intent ${text(event.payload, "intentId") || event.subjectId}`
            : question,
        body: line?.text ?? event.kind,
        outcome:
          event.kind === "intent.completed"
            ? text(event.payload, "outcome") || null
            : null,
      };
    }
    case "plan.attempt.steered":
      return {
        ...base,
        kind: "plan.attempt.steered",
        headline: "Worker steered",
        body: `The main agent steered attempt ${text(event.payload, "attemptId")} (intent ${text(event.payload, "intentId")}); the harness took it: ${text(event.payload, "message")}`,
        outcome: null,
      };
    // A stray worker the round's main agent stopped (slice 6c): an event in the round's
    // stream, never stage output. Its reason, not its message — the message is on the
    // attempt ("Stop message to the worker").
    case "plan.attempt.stopped":
      return {
        ...base,
        kind: "plan.attempt.stopped",
        headline: "Worker stopped by the planner",
        body: `The main agent stopped attempt ${text(event.payload, "attemptId")} (intent ${text(event.payload, "intentId")}): ${text(event.payload, "reason")}. ${event.payload !== null && (event.payload as { messageDelivered?: unknown }).messageDelivered === false ? "Its stop message could not be delivered first; " : "Its stop message was delivered first; "}the chain moves on to the next worker with it.`,
        outcome: null,
      };
    // A goal paused or resumed, and a save of the target's goal defaults (goal-loop slice
    // 2): records an operator reads, with no item kind of their own, so `record.other`
    // with words rather than the raw kind.
    case "goal.paused":
    case "goal.resumed":
      return {
        ...base,
        kind: "record.other",
        // What a reader re-reads the goal on; the headline below is display text only.
        goalStatus: {
          goalId: event.subjectId,
          status: event.kind === "goal.paused" ? "paused" : "running",
        },
        // A goal's first resume is its start (bug-forge 5): created paused, never run.
        headline:
          event.kind === "goal.paused"
            ? "Goal paused"
            : (event.payload as { first?: unknown } | null)?.first === true
              ? "Goal started"
              : "Goal resumed",
        body:
          event.kind === "goal.paused"
            ? `${goalPausedBy(event.payload)}: no new planner rounds or attempts start until it is resumed, and what runs is asked to wrap up.${pauseReason(event.payload)}`
            : (event.payload as { first?: unknown } | null)?.first === true
              ? "The goal was started: planner rounds and attempts may start."
              : "The goal was resumed: planner rounds and attempts may start again.",
        outcome: null,
      };
    // YOLO mode (round yolo1): the switch, and the goal agent's question.
    case "goal.yolo_on":
    case "goal.yolo_off":
      return {
        ...base,
        kind: "record.other",
        goalYolo: {
          goalId: event.subjectId,
          on: event.kind === "goal.yolo_on",
        },
        headline:
          event.kind === "goal.yolo_on"
            ? "YOLO mode turned on"
            : "YOLO mode turned off",
        body:
          event.kind === "goal.yolo_on"
            ? "The operator turned YOLO mode on: from the next round, bit's agents decide what would wait for them."
            : "The operator turned YOLO mode off: what waits is theirs to decide again.",
        outcome: null,
      };
    case "goal.yolo_requested":
      return {
        ...base,
        kind: "record.other",
        headline: "YOLO mode asked for",
        body: "The goal agent asked the operator whether to turn YOLO mode on.",
        outcome: null,
      };
    // A goal's wind-down finished (slice 6d): every worker and planner stage it asked has
    // ended, and their sessions with them. Its goal-agent chats were never part of it.
    case "goal.wound_down": {
      const why = text(event.payload, "why");
      const forced = count(event.payload, "forceStopped");
      const restart = text(event.payload, "settledBy") === "restart";
      return {
        ...base,
        kind: "record.other",
        goalStatus: {
          goalId: event.subjectId,
          status: why === "paused" ? "paused" : "ended",
        },
        headline: "Wind-down finished",
        body: restart
          ? // Only what this server knows (bug-forge B fix 2): it holds none of the sessions,
            // and the startup reaper ran before this was written. Whether a process the
            // killed server left would not stop is the reaper's line, not this record's.
            "The server stopped while the goal's agents wound down, cutting it short; this server holds none of the goal's worker or planner sessions. Agent processes the stopped server left behind had been ended by the time it started again, and its startup log names any that would not stop."
          : // Said as what is known when it is written (review 1, N1): a worker's chain step
            // may still be ending its session for a few seconds after its turn ended.
            `Every worker and planner stage the goal asked to wrap up has stopped working${forced > 0 ? `, ${String(forced)} of them force-stopped when the window ran out` : ""}; their sessions are ended as each one lets go. The goal chat stays open.`,
        outcome: null,
      };
    }
    // A target's facts (findings loop F2; F2 review 1, L1): each move in words, under its
    // own kind, so a reader can re-read the facts on it. The fact is quoted whole — a fact
    // is a few sentences, and the Event log is where a decline's sentence is kept.
    case "fact.written":
    case "fact.edited":
    case "fact.retired":
    case "fact.moved":
    case "fact.kept":
    case "fact.contradicted":
    case "fact.contradiction_withdrawn": {
      const fact = `“${text(event.payload, "body")}”`;
      const where = (key: string): string => {
        const path = text(event.payload, key);
        return path === "" ? "the whole target" : path;
      };
      const { writer, heard } = writtenBy(event);
      const words: Record<typeof event.kind, readonly [string, string]> = {
        "fact.moved": [
          "Fact moved",
          `The operator moved a fact from ${where("from")} to ${where("nodePath")}: ${fact}`,
        ],
        "fact.kept": [
          "Fact kept",
          `The operator kept a fact a check contradicted, as it reads: ${fact}`,
        ],
        "fact.contradicted": [
          "Fact contradicted",
          `Attempt ${text(event.payload, "attemptId")}, checking it, disagreed with a fact: ${fact} Its reason: ${text(event.payload, "reason")}`,
        ],
        "fact.contradiction_withdrawn": [
          "Fact mark withdrawn",
          `Attempt ${text(event.payload, "attemptId")} had disagreed with a fact, but its model refused part of the check, so its mark on the fact is gone: ${fact}`,
        ],
        "fact.written": [
          "Fact written",
          `${writer} a fact${heard === "" ? "" : ` on ${where("nodePath")}`}: ${fact}${heard}`,
        ],
        "fact.edited": [
          "Fact edited",
          `The operator edited a fact. It now reads: ${fact}`,
        ],
        "fact.retired": [
          "Fact retired",
          `The operator retired a fact: ${fact}`,
        ],
      };
      const [headline, body] = words[event.kind];
      return { ...base, kind: event.kind, headline, body, outcome: null };
    }
    // A target's findings (findings loop F6a): each move in words, under its own kind, so a
    // reader can re-read the findings on it.
    case "finding.stored":
      return {
        ...base,
        kind: event.kind,
        headline: "Finding stored",
        body: `Finding intent ${text(event.payload, "intentId")} was confirmed, and bit stored it as ${text(event.payload, "findingId")}: “${text(event.payload, "claim")}”`,
        outcome: null,
      };
    case "finding.updated":
      return {
        ...base,
        kind: event.kind,
        headline: "Finding qualified",
        body: `The main agent of round ${text(event.payload, "roundId")} wrote revision ${String(count(event.payload, "revision"))} of ${text(event.payload, "findingId")}: ${text(event.payload, "whatChanged")}`,
        outcome: null,
      };
    case "finding.withdrawn":
      return {
        ...base,
        kind: event.kind,
        headline: "Finding withdrawn",
        body: `The operator withdrew ${text(event.payload, "findingId")}: ${text(event.payload, "reason")}`,
        outcome: null,
      };
    // A goal's links to the goals it reads (surface tree ST4).
    case "goal.reads.linked":
    case "goal.reads.unlinked": {
      const linked = event.kind === "goal.reads.linked";
      return {
        ...base,
        kind: event.kind,
        headline: linked
          ? "Goal reads another"
          : "Goal stopped reading another",
        body: linked
          ? `The operator let goal ${text(event.payload, "readerGoalId")} read the observations of goal ${text(event.payload, "sourceGoalId")} as its own.`
          : `The operator stopped goal ${text(event.payload, "readerGoalId")} reading the observations of goal ${text(event.payload, "sourceGoalId")}.`,
        outcome: null,
      };
    }
    // A target's constraints (surface tree ST3b-2): each move in words, under its own
    // kind, so a reader re-reads the constraints on it. The rule is quoted whole.
    case "constraint.proposed":
    case "constraint.judged":
    case "constraint.written":
    case "constraint.approved":
    case "constraint.rejected":
    case "constraint.edited":
    case "constraint.moved":
    case "constraint.retired":
    case "constraint.deleted": {
      const rule = `“${text(event.payload, "rule")}”`;
      const path = text(event.payload, "nodePath");
      const on = path === "" ? "the whole target" : path;
      const decision = text(event.payload, "decision");
      const remark = text(event.payload, "remark");
      const { writer, heard } = writtenBy(event);
      const words: Record<typeof event.kind, readonly [string, string]> = {
        "constraint.proposed": [
          "Constraint proposed",
          `A worker proposed a ${text(event.payload, "kind")} constraint on ${on}: ${rule} It is given to no agent until it is approved.`,
        ],
        "constraint.judged": [
          decision === "approve"
            ? "Constraint approved by the butler"
            : "Constraint sent to the operator",
          decision === "approve"
            ? `The butler approved a constraint: ${rule} Every agent working where it reaches is given it.`
            : `The butler sent a proposed constraint to the operator${decision === "duplicate" ? " as a duplicate of an approved one" : ""}: ${rule}${remark === "" ? "" : ` Its remark: ${remark}`}`,
        ],
        "constraint.written": [
          "Constraint written",
          `${writer} a constraint on ${on}: ${rule}${heard}`,
        ],
        "constraint.approved": [
          "Constraint approved",
          `The operator approved a constraint on ${on}: ${rule}`,
        ],
        "constraint.rejected": [
          "Constraint rejected",
          `The operator rejected a proposed constraint: ${rule} Reason: ${text(event.payload, "reason")}`,
        ],
        "constraint.edited": [
          "Constraint edited",
          `The operator edited a constraint on ${on}. It now reads: ${rule}`,
        ],
        "constraint.moved": [
          "Constraint moved",
          `The operator moved a constraint to ${on}: ${rule}`,
        ],
        "constraint.retired": [
          "Constraint retired",
          `The operator retired a constraint on ${on}: ${rule} No agent is given it from now on.`,
        ],
        "constraint.deleted": [
          "Constraint deleted",
          `The operator deleted a constraint on ${on}: ${rule}`,
        ],
      };
      const [headline, body] = words[event.kind];
      return { ...base, kind: event.kind, headline, body, outcome: null };
    }
    // Written no more (surface tree ST3b-2: agents save no facts), and still in logs from
    // before: said in the words they always had, as a record of no kind of its own — no
    // reader re-reads anything on them, and a decline's sentence is kept nowhere else.
    case "fact.saved":
    case "fact.approved":
    case "fact.declined": {
      const fact = `“${text(event.payload, "body")}”`;
      const words: Record<typeof event.kind, readonly [string, string]> = {
        "fact.saved": [
          "Fact saved for review",
          `${FACT_SAVER_WORDS[text(event.payload, "role")] ?? "An agent"} saved a fact for the operator's review: ${fact}`,
        ],
        "fact.approved": [
          "Fact approved",
          `The operator approved a fact: ${fact}`,
        ],
        "fact.declined": [
          "Fact declined",
          `The operator declined a fact: ${fact} Reason: ${text(event.payload, "reason")}`,
        ],
      };
      const [headline, body] = words[event.kind];
      return { ...base, kind: "record.other", headline, body, outcome: null };
    }
    // A positive's triage (findings loop F4): what the worker's transcript shows between
    // its record_observation call and that call's answer, and what a goal's page re-reads
    // its intents on. The triager's reason is quoted whole: it is what the worker was told.
    case "observation.triage.started": {
      const cited = count(event.payload, "citedRequests");
      return {
        ...base,
        kind: "triage.started",
        headline: "Sent a positive to the triager",
        body: `Waiting for the triager: it checks the claim “${text(event.payload, "testedClaim")}” against the ${String(cited)} request${cited === 1 ? "" : "s"} it cites. The worker gets its answer before it goes on.`,
        outcome: null,
      };
    }
    case "observation.triage.valid":
    case "observation.triage.marked_valid": {
      const operator = event.kind === "observation.triage.marked_valid";
      const reason = text(event.payload, "reason");
      const observation = text(event.payload, "observationId");
      return {
        ...base,
        kind: "triage.valid",
        headline: operator ? "Marked valid by you" : "Triage valid",
        body: operator
          ? `You confirmed ${observation} without the triager.`
          : `${field(event.payload, "late") === true ? "On a re-triage, the" : "The"} triager found ${observation} valid${reason === "" ? "." : `: ${reason}`}`,
        outcome: "valid",
      };
    }
    // A result's check that came to nothing (F5 review 1, N3; its own kind since F5
    // review 2, N2): the observation it rested on was dismissed meanwhile. Not the
    // triager's dismissal of the result, and none of the worker's three. A row written
    // before the kind existed is a `…dismissed` with `voided: true`, and reads the same.
    // Of an observation (round graphids): the same claim was recorded from a second call.
    case "observation.triage.voided":
      return text(event.payload, "subject") === "observation"
        ? {
            ...base,
            kind: "triage.voided",
            headline: "Positive sent twice, kept once",
            body: text(event.payload, "reason"),
            outcome: null,
          }
        : voidedResult();
    case "observation.triage.dismissed":
    case "observation.triage.operator_dismissed": {
      if (field(event.payload, "voided") === true) return voidedResult();
      const operator = event.kind === "observation.triage.operator_dismissed";
      const reason = text(event.payload, "reason");
      const dismissal = count(event.payload, "dismissal");
      const late = field(event.payload, "late") === true;
      return {
        ...base,
        kind: "triage.dismissed",
        headline: operator
          ? "Dismissed by you"
          : late
            ? "Triage dismissed on a re-triage"
            : `Triage dismissed · ${String(Math.max(1, dismissal))} of ${String(MAX_TRIAGE_DISMISSALS)}`,
        body: `${operator ? "You" : "Triager"}: ${reason}${
          late
            ? " The positive no longer counts, and its intent reopens for the next worker."
            : dismissal >= MAX_TRIAGE_DISMISSALS
              ? " Nothing was recorded. After a third dismissal the worker records the claim as Inconclusive · triage dismissed."
              : " Nothing was recorded; the worker may fix its evidence and record it again."
        }`,
        outcome: "dismissed",
      };
    }
    case "observation.triage.pending": {
      const cause = text(event.payload, "cause");
      const reason = text(event.payload, "reason");
      return {
        ...base,
        kind: "triage.pending",
        headline: `Triage pending${
          Schema.is(TriageCause)(cause)
            ? ` · ${TRIAGE_CAUSE_LABELS[cause].toLowerCase()}`
            : ""
        }`,
        body: `${
          Schema.is(TriageCause)(cause)
            ? TRIAGE_CAUSE_SENTENCES[cause]
            : "Could not be checked."
        } The positive is recorded and its intent stays open until it is checked. Nothing waits on the worker.${reason === "" ? "" : ` (${reason})`}`,
        outcome: "pending",
      };
    }
    case "observation.triage.unchecked":
      return {
        ...base,
        kind: "triage.unchecked",
        headline: "Left unchecked",
        body: `The goal is in YOLO mode, so bit does not wait for this check: ${text(event.payload, "reason")} The positive supports no finding and cannot end the goal until it is checked.`,
        outcome: null,
      };
    case "observation.triage.retriage_requested":
      return {
        ...base,
        kind: "triage.retriage",
        headline: "Re-triage started by you",
        body: `You asked for ${text(event.payload, "observationId")} to be checked again; a fresh triager session checks the stored claim.`,
        outcome: null,
      };
    /*
     * A report's moves through its review (findings loop F6b-1; F6b-2 review 1, M1): one
     * item per Event-log entry, under the attempt that submitted it. They are what a goal's
     * page re-reads its intents on, and nothing else: no screen draws them (F6b-2 review 2,
     * n4) — the worker's `submit_report` and `await_report_verdict` rows already say where
     * the report stands (A12 W7) — so they carry their kind and no words.
     */
    case "report.submitted":
    case "report.triaging":
    case "report.reviewing":
    case "report.accepted":
    case "report.returned":
    case "report.dismissed":
    case "report.review_failed":
    case "report.rerun":
    case "report.unchecked":
      return {
        ...base,
        kind: event.kind,
        headline: "",
        body: "",
        outcome: null,
      };
    // The operator's corrections to the surface tree (surface tree ST1; review 1, L4), and
    // the butler's merges (round graphids), each naming who made it:
    // plain lines in words, like the goal defaults below. The paths are the payload's, as
    // the nodes stood — the record of the change; the node id beside them is not, since a
    // later merge or split may delete that node.
    case "surface.merged": {
      const merged = texts(event.payload, "merged");
      const into = text(event.payload, "into");
      const who =
        text(event.payload, "by") === "butler" ? "The butler" : "The operator";
      return {
        ...base,
        kind: "record.other",
        headline: SURFACE_MERGED_HEADLINE,
        body:
          merged.length === 1
            ? `${who} made ${merged[0] ?? ""} the template ${into}. What is recorded under it from now on lands in that template.`
            : `${who} merged ${merged.join(" and ")} into the template ${into}. What is recorded under those segments from now on lands in that template.`,
        outcome: null,
      };
    }
    case "surface.split": {
      const segments = texts(event.payload, "segments");
      const into = texts(event.payload, "into");
      const one = segments.length === 1;
      return {
        ...base,
        kind: "record.other",
        headline: SURFACE_SPLIT_HEADLINE,
        body: `The operator took ${segments.map((segment) => `'${segment}'`).join(", ")} out of the template ${text(event.payload, "template")}: ${into.join(", ")} ${one ? "is its own node" : "are their own nodes"} now, and what is recorded under ${one ? "that segment" : "those segments"} from now on stays there.`,
        outcome: null,
      };
    }
    // The operator's withdrawal (round contexts3). Its page reads its own view again.
    case "connection.withdrawn":
      return {
        ...base,
        kind: "record.other",
        headline: CONNECTION_WITHDRAWN_HEADLINE,
        body: `The operator took back what observation ${text(event.payload, "observationId")} shows of ${text(event.payload, "reached")}: “${text(event.payload, "reason")}”. The observation itself stays.`,
        outcome: null,
      };
    // What agents may do with a reached service was set (round contexts4). Both pages with
    // a control for it read their view again.
    case "permission.set": {
      const option = text(event.payload, "option");
      const service = text(event.payload, "service");
      return {
        ...base,
        kind: "record.other",
        headline: PERMISSION_SET_HEADLINE,
        body: `${goalIdFromScope(event.callerScope) === undefined ? "The operator" : "The goal agent, on the operator's word,"} set what agents may do with ${service === "" ? "what they reach through in-scope hosts" : service}: ${optionLabel(option) ?? "it follows the target again"}.`,
        outcome: null,
      };
    }
    case "goal.defaults.saved":
      return {
        ...base,
        kind: "record.other",
        headline: "Goal defaults saved",
        body: `The target's goal defaults were saved as v${String(count(event.payload, "version"))}. Goals that already exist keep their own settings.`,
        outcome: null,
      };
    default:
      return {
        ...base,
        kind: "record.other",
        headline: event.kind,
        body: `This build does not render '${event.kind}' events. It is in this target's record at sequence ${String(event.sequence)}.`,
        outcome: null,
      };
  }
};

/** The goal-agent session a record's caller scope names, as an optional field (slice 6a). */
const goalSessionOf = (
  callerScope: string | null,
): { readonly goalSessionId?: string } => {
  const goalSessionId = goalSessionIdFromScope(callerScope);
  return goalSessionId === undefined ? {} : { goalSessionId };
};

/* ── Projecting live activity ────────────────────────────────────────────────── */

/** The one id a narration subject carries, whichever kind it is. */
const subjectKey = (subject: NarrationSubject): string => {
  switch (subject._tag) {
    case "attempt":
      return subject.attemptId;
    case "round":
      return subject.roundId;
    case "goal":
      return subject.goalSessionId;
    case "import":
      return subject.importId;
  }
};

/**
 * Whose session an item is about, as the four nullable ids: exactly one is set, which is what
 * the subject's tag buys — an attempt's narration has no round and a round's has no attempt,
 * and neither is a field left unfilled. The supervisor publishes under the identity whose
 * session it opened, and a replay is read for one subject, so this is not a guess.
 */
const subjectIds = (subject: NarrationSubject) => ({
  attemptId: subject._tag === "attempt" ? subject.attemptId : null,
  roundId: subject._tag === "round" ? subject.roundId : null,
  goalId: subject._tag === "goal" ? subject.goalId : null,
  // Which of the goal's several conversations (slice 6a): beside the goal, never instead.
  // Only on a goal's frames: every other subject's frames are as they were.
  ...(subject._tag === "goal" ? { goalSessionId: subject.goalSessionId } : {}),
  importId: subject._tag === "import" ? subject.importId : null,
});

/**
 * A streamed block's id on the wire: the harness's, under the session that streamed it.
 * The harness promises it unique within one session, and two sessions narrate onto one
 * target's stream (an importer's and a goal's), so the session is part of it.
 */
const wireBlockId = (
  harnessSessionId: string,
  detail: {
    readonly blockId?: string | undefined;
    readonly call?: string | undefined;
  },
) =>
  detail.blockId === undefined
    ? {}
    : {
        blockId: `${harnessSessionId}:${detail.blockId}`,
        // The block's model call, under the session for the same reason (A6 U5 review):
        // what a reader compares for "the same call", rather than reading `blockId`.
        ...(detail.call === undefined
          ? {}
          : { blockCall: `${harnessSessionId}:${detail.call}` }),
      };

/** The fields of a {@link LiveItem} that say where and when, not what. */
type ItemBase = Pick<
  LiveItem,
  | "_tag"
  | "id"
  | "origin"
  | "sequence"
  | "at"
  | "attemptId"
  | "roundId"
  | "goalId"
  | "importId"
>;

/**
 * The `turn.carried` item (A6 U6 review 2): the turn of the messages `messageIds` name
 * ended before it wrote anything, and the harness sent them on with the next message, whose
 * turn reads both — and answers both, if a Stop does not end it first (review 3). Nothing to read: a chat draws the turn's note from it, never a row.
 * Live from Claude Code's cut turn (`carried`), and on replay from two stored operator
 * messages in a row ({@link projectReplay}).
 */
const carriedItem = (
  base: ItemBase,
  messageIds: readonly string[],
): LiveItem => ({
  ...base,
  kind: "turn.carried",
  headline: "Went on with the next message",
  body: "",
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
  ...(messageIds.length === 0 ? {} : { messageIds: [...messageIds] }),
});

/**
 * A harness note as a `turn.other` item: `headline` what it is (an entry's type, or the
 * harness's `marker` — `interrupted` for Claude Code's interrupt marker), `body` its words,
 * capped. What a replay draws for a stored entry that is not a message or a part, and what
 * live narration draws for the interrupt marker (A6 U6 review 3), so the two agree.
 */
const markerItem = (
  base: ItemBase,
  headline: string,
  body: string,
): LiveItem => ({
  ...base,
  kind: "turn.other",
  headline,
  body: truncateNarration(body),
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
});

/**
 * A harness's error as a `turn.other` item headed `error`, live and replayed alike. A
 * process exit says so ({@link LiveItem.processExit}); one between turns failed no turn, so
 * its outcome is `null` (follow-ups B, item 1).
 */
const errorItem = (
  base: ItemBase,
  message: string,
  processExit: { readonly duringTurn: boolean } | undefined,
): LiveItem => ({
  ...base,
  kind: "turn.other",
  headline: "error",
  body: truncateNarration(message),
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: processExit?.duringTurn === false ? null : "failed",
  ...(processExit === undefined
    ? {}
    : { processExit: { duringTurn: processExit.duringTurn } }),
});

/** A sub-agent's state as the contract's view: every field but the tag and the model. */
const subagentView = (detail: SubagentState): SubagentView => ({
  callId: detail.callId,
  tool: detail.tool,
  agentType: detail.agentType,
  description: detail.description,
  task: detail.task,
  background: detail.background,
  status: detail.status,
  startedAt: detail.startedAt,
  endedAt: detail.endedAt,
  calls: detail.calls,
  lines: detail.lines,
  activity: detail.activity,
  result: detail.result,
  failure: detail.failure,
  stop: detail.stop,
});

/**
 * One reply, thinking block, tool call, tool result or sub-agent state as one item, or
 * nothing — **the one
 * projection live narration and a replay share** (A6 F10).
 *
 * {@link projectNarration} calls it for a live entry and {@link projectReplay} for each part
 * of a stored message, so the item a reloaded conversation draws is the item the watched one
 * drew: same kind, headline, body, tool names, call id, outcome, `blockId` and `model`.
 * Only the {@link ItemBase} differs — the id space, and when.
 */
export const projectPart = (
  base: ItemBase,
  detail: MessagePart,
  subject: NarrationSubject,
  harnessSessionId: string,
): LiveItem | undefined => {
  /**
   * The registration whose prefix this subject's tool names carry.
   *
   * Derived from the subject rather than searched for, which is what makes the reduction
   * below exact: the server was registered as `bit-<id>` for a goal chat or an import
   * (`harness/liveAgentSessions.ts`), or under the fixed name of a worker
   * (`WORKER_MCP_SERVER`) or a planner stage (`plannerStageServerName`), so the only prefix
   * stripped is the one this application chose. A harness's own `bash` is untouched.
   * `mcpToolName.ts` carries the observed wire forms and the evidence for each.
   */
  const nameOf = (raw: string | undefined): string | undefined =>
    subject._tag === "round"
      ? bareRoundToolName(raw, subject.roundId)
      : subject._tag === "attempt"
        ? bareAttemptToolName(raw, subject.attemptId)
        : bareToolName(raw, bitMcpServerName(subjectKey(subject)));
  const model =
    detail._tag === "toolResult" || detail.model === undefined
      ? {}
      : { model: detail.model };
  switch (detail._tag) {
    case "subagent":
      // One state of a sub-agent; the reader keeps the newest per `callId` (`live.ts`).
      return {
        ...base,
        kind: "subagent",
        headline: detail.agentType ?? "sub-agent",
        body: detail.description,
        tool: detail.tool,
        toolName: detail.tool,
        input: null,
        output: null,
        callId: detail.callId,
        outcome: detail.status,
        // The card's whole view (A7-S, E7): the contract's fields, without the tag and model.
        subagent: subagentView(detail),
        ...model,
      };
    case "reply":
      // A reply with no text is the harness closing an empty block. Nothing to show, and
      // an empty bubble would read as the agent having said nothing when it said nothing
      // *yet*.
      return detail.text.trim() === ""
        ? undefined
        : {
            ...base,
            kind: "turn.reply",
            headline: "Reply",
            body: detail.text,
            tool: null,
            toolName: null,
            input: null,
            output: null,
            callId: null,
            outcome: null,
            ...wireBlockId(harnessSessionId, detail),
            ...model,
          };
    case "toolCall":
      return {
        ...base,
        kind: "tool.call",
        headline: detail.tool ?? "Tool call",
        // The name, not a sentence about it, when there is one: the arguments underneath
        // are what the operator reads. An unnamed call says so rather than being dressed up.
        body:
          detail.tool === undefined
            ? "A tool call the harness had not yet named."
            : "",
        tool: detail.tool ?? null,
        // The same name with our MCP prefix off, so a consumer can recognise `create_exploration_intent`
        // without knowing which driver reported it or which round registered it. The
        // planner chat's merge rule matches on this and shipped broken matching on `tool`.
        toolName: nameOf(detail.tool) ?? null,
        input: detail.input === "" ? null : detail.input,
        output: null,
        // Carried through so a result can be paired with *this* call rather than with
        // whichever call to the same tool is nearest on screen. Both harnesses run tools
        // concurrently, so that is not a hypothetical ordering.
        callId: detail.callId,
        outcome: null,
        ...model,
      };
    case "toolResult":
      return {
        ...base,
        kind: "tool.result",
        headline: detail.tool ?? "Tool result",
        body: "",
        tool: detail.tool ?? null,
        toolName: nameOf(detail.tool) ?? null,
        input: null,
        output: detail.output === "" ? null : detail.output,
        // The only thing that says which call this answers. Claude Code's `tool_result`
        // block carries no tool name at all, so for that harness this is the *whole*
        // pairing, and matching on the name would not merely be weaker — it would be
        // impossible.
        callId: detail.callId,
        outcome: detail.failed ? "failed" : "ok",
      };
    case "thinking":
      /*
       * What was considered, collapsed into one row.
       *
       * An empty block produces nothing, for the reason an empty `reply` does: both drivers
       * close a block they put nothing in — Claude Code emitted `{ type: "thinking",
       * thinking: "" }` in the probe's own run — and a row saying the agent thought nothing
       * is a claim about the model, not a fact about the stream.
       *
       * The `headline` says what the row is and the `body` is the text. Nothing here marks
       * it as a record of anything: it is `activity`, like every other narration item, and
       * the chat is where it is labelled as what was *considered* rather than what happened.
       */
      return detail.text.trim() === ""
        ? undefined
        : {
            ...base,
            kind: "turn.thinking",
            headline: "Thinking",
            body: detail.text,
            tool: null,
            toolName: null,
            input: null,
            output: null,
            callId: null,
            outcome: null,
            ...wireBlockId(harnessSessionId, detail),
            ...model,
          };
  }
};

/** How one replayed session's `user` entries are read. See {@link projectReplay}. */
export type ReplayUserEntries =
  /** A conversation's: the operator's own words, a `turn.operator` item each. */
  | "operator"
  /**
   * A worker attempt's since bug-forge C3 (A12 W2): each message as the caller classifies
   * it — a message bubble under its sender's headline ("You", "Goal chat", "Planner"), a
   * line of bit's own, or nothing (the opening trigger, whose task the `read_task` call
   * shows).
   */
  | ((entry: MessageEntry) => ReplayUserAs)
  /** A planner round's: a steer it was sent, a `turn.other` item labelled `user`. */
  | "other"
  /**
   * A worker attempt's (bug-forge C1 fix 1, L3): every message is bit's — its brief, a
   * steer, a stop or wind-down request — so each is a line of bit's own, a `turn.other`
   * item labelled `bit`, which the chat draws as bit's message as the goal chat does.
   */
  | "bit";

/** How a classified `user` entry is drawn (see {@link ReplayUserEntries}). */
export type ReplayUserAs =
  | { readonly as: "message"; readonly headline: string }
  | { readonly as: "bit" }
  | { readonly as: "drop" };

/** What {@link projectReplay} made of a session's stored messages. */
export interface ReplayProjection {
  readonly items: readonly LiveItem[];
  /** Entries that produced no item at all: nothing in them to show. */
  readonly blank: number;
}

/**
 * A session's stored messages as the **items the live stream carries** (A6 F10).
 *
 * The replay half of "one renderer for live and replay". Each entry's parts go through
 * {@link projectPart}, the projection {@link projectNarration} uses, so a reloaded
 * conversation is the same items the watched one was, attributed to the same subject. What a
 * stored message has that the live stream does not is drawn too, each as what it is:
 *
 * - a `user` entry's words — the operator's in a conversation (`turn.operator`, `You`, with
 *   the files the message carried as `attachments`), a steer in a planner round
 *   (`turn.other`, labelled `user`). The caller trims its own
 *   framing off the text first, and drops an entry it never wants shown (a round's prompt).
 * - a `user` entry the harness wrote itself ({@link MessageEntry.marker}) — Claude Code's
 *   `[Request interrupted by user for tool use]` after a Stop, its `<task-notification>`
 *   when a task ends, its summary when it compacts a session — as `turn.other` under what
 *   it marks (`interrupted`, `task`, `compacted`), in either kind of session: nobody said
 *   it, so it is never `You` and never opens a turn of the operator's, and it stays on
 *   screen because it is where the Stop landed, the task ended, or the replay begins.
 * - an entry the harness lists that is neither side — a harness's own `shell`, `synthetic`
 *   or `system` entry — as `turn.other` under the harness's own word, so it never reads as the agent;
 * - an `error` the harness recorded on an entry, as `turn.other` labelled `error`,
 *   `outcome` `failed` — once a turn: a harness may record a failed turn's error on its
 *   assistant message **and** on the `idle` entry that ends the turn, and live narrates
 *   only the second. An `idle` entry's error that
 *   repeats one already drawn since the turn's `user` entry is dropped (A6 U4 review).
 * - an operator message stored **directly before another**, nothing the harness wrote
 *   between them, as a `turn.carried` item after it (A6 U6 review 2): its turn ended before
 *   it wrote anything and the harness sent it on with the next, whose turn reads both —
 *   what Claude Code stores when a Send now cuts a turn that has produced nothing yet. The
 *   item live narration draws for that cut, so the turn reads the same reloaded. Not for
 *   the session's last message (nothing follows it) nor one a Stop ended (the CLI's
 *   interrupt marker is between), which both still read as unanswered.
 *
 * Ids are `replay:<n>`, `n` the item's position in this answer: a render key, never a cursor
 * and never an activity order (`activity:<n>`), so a client's replay/live floor cannot read
 * one. Every body is capped as a live part's is ({@link truncateNarration}). `at` is the entry's own time, or `fallbackAt` (when the answer was built) for an
 * entry whose harness kept none — or, where the harness keeps one time per message, when it
 * finished the message ({@link MessageEntry.endedAt}), which is what a live item's time is;
 * a message it never marked finished keeps its start and says so (`endUnknown`). `model` is each assistant entry's own, which is what a
 * turn's footer names rather than the session's current model.
 */
export const projectReplay = (input: {
  readonly entries: readonly MessageEntry[];
  readonly subject: NarrationSubject;
  readonly harnessSessionId: string;
  readonly users: ReplayUserEntries;
  readonly fallbackAt: number;
}): ReplayProjection => {
  const items: LiveItem[] = [];
  let blank = 0;
  const ids = subjectIds(input.subject);
  const baseAt = (at: number): ItemBase => ({
    _tag: "item",
    id: `replay:${String(items.length)}`,
    origin: "activity",
    sequence: null,
    at,
    ...ids,
  });
  /*
   * Every body below is capped as a live part's text is (`truncateNarration`, which says in
   * the value that it cut): a stored entry is not bounded by anything the stream bounds,
   * and a harness's own `system` entry can be a whole tool catalogue.
   */
  const note = (at: number, headline: string, body: string, failed: boolean) =>
    items.push({
      ...markerItem(baseAt(at), headline, body),
      outcome: failed ? "failed" : null,
    });
  /** The errors drawn since the last `user` entry: a turn's, for the `idle` rule above. */
  let turnErrors = new Set<string>();
  /**
   * The operator message the entry before this one was, by the ids it names, if it was one:
   * for the `turn.carried` rule above. Any other entry in between — a reply, a tool result,
   * the CLI's interrupt marker, a harness note — clears it.
   */
  let lastOperator: readonly string[] | undefined;
  for (const entry of input.entries) {
    const before = items.length;
    const previousOperator = lastOperator;
    lastOperator = undefined;
    const started = entry.at ?? input.fallbackAt;
    /*
     * The item's time: the entry's, or when the harness finished it where it keeps one time
     * per message (`endedAt`). Only the entry's own parts move; a `user` entry has none.
     */
    const at =
      entry.endedAt === undefined || entry.endedAt === null
        ? started
        : entry.endedAt;
    const untimed = entry.endedAt === null;
    if (entry.type === "user") {
      // A message opens a turn; a note the harness wrote in the user's place does not.
      if (entry.marker === undefined) turnErrors = new Set<string>();
      if (entry.text.trim() !== "") {
        if (entry.marker !== undefined) {
          // Words the harness stored in the user's place, never sent by anyone: drawn as
          // what they mark, so a Stop shows where it landed and is not read as a message.
          note(at, entry.marker, entry.text, false);
        } else if (typeof input.users === "function") {
          const as = input.users(entry);
          if (as.as === "message")
            items.push({
              ...baseAt(at),
              kind: "turn.operator",
              headline: as.headline,
              body: truncateNarration(entry.text),
              tool: null,
              toolName: null,
              input: null,
              output: null,
              callId: null,
              outcome: null,
              ...(entry.messageIds === undefined ||
              entry.messageIds.length === 0
                ? {}
                : { messageIds: [...entry.messageIds] }),
            });
          else if (as.as === "bit") note(at, "bit", entry.text, false);
        } else if (input.users === "operator") {
          // Straight after another message, with nothing the harness wrote between: that
          // one's turn ended before it wrote anything, and its message went on with this one.
          if (previousOperator !== undefined) {
            items.push(carriedItem(baseAt(at), previousOperator));
          }
          lastOperator = entry.messageIds ?? [];
          items.push({
            ...baseAt(at),
            kind: "turn.operator",
            headline: "You",
            body: truncateNarration(entry.text),
            tool: null,
            toolName: null,
            input: null,
            output: null,
            callId: null,
            outcome: null,
            // Which steer of ours this is, where the driver could name it (A6 U4 review 2):
            // what a client joins its own row and the message's `turn.taken` to. Several when
            // the harness stored several steers as one entry (review 3).
            ...(entry.messageIds === undefined || entry.messageIds.length === 0
              ? {}
              : { messageIds: [...entry.messageIds] }),
            // The files the message carried (A6 F9), its path lines already out of `body`.
            ...(entry.attachments === undefined ||
            entry.attachments.length === 0
              ? {}
              : { attachments: entry.attachments }),
          });
        } else {
          note(at, input.users === "bit" ? "bit" : "user", entry.text, false);
        }
      }
    } else if (entry.type !== "assistant" && entry.text.trim() !== "") {
      note(at, entry.type, entry.text, false);
    }
    for (const part of entry.parts) {
      const item = projectPart(
        baseAt(at),
        part,
        input.subject,
        input.harnessSessionId,
      );
      if (item !== undefined) items.push(item);
    }
    // An assistant entry whose words were never parts (a driver that gives text only). Not
    // one whose words are its error (Claude Code's stored API error), drawn as that below.
    if (
      entry.type === "assistant" &&
      entry.parts.length === 0 &&
      entry.text.trim() !== "" &&
      entry.error === undefined
    ) {
      items.push({
        ...baseAt(at),
        kind: "turn.reply",
        headline: "Reply",
        body: truncateReply(entry.text),
        tool: null,
        toolName: null,
        input: null,
        output: null,
        callId: null,
        outcome: null,
        ...(entry.model === undefined ? {} : { model: entry.model }),
      });
    }
    if (entry.error !== undefined) {
      const said = entry.error.trim();
      if (!(entry.type === "idle" && turnErrors.has(said))) {
        items.push(errorItem(baseAt(at), entry.error, entry.processExit));
      }
      turnErrors.add(said);
    }
    // A message the harness never marked finished: its items' time is its start, and says so.
    if (untimed) {
      for (let index = before; index < items.length; index += 1) {
        const item = items[index];
        if (item !== undefined) items[index] = { ...item, endUnknown: true };
      }
    }
    if (items.length === before) blank += 1;
  }
  return { items, blank };
};

/**
 * One narration entry as one live frame, or nothing.
 *
 * `undefined` is the common answer and is the point: most of what a harness narrates is a
 * token delta, a step boundary or a *cumulative* usage total, and `NarrationDetail` reads
 * those as `opaque`. Dropping them here is sound in a way it would not be on the record
 * channel — this channel never claims to be complete — and it is what keeps one item on the
 * wire per reply block and per tool call instead of hundreds per turn.
 *
 * **Not every entry becomes an item.** A `usage` entry becomes a {@link LiveUsage} frame,
 * which is a measurement about the session rather than a turn in it: `live.ts` has the full
 * reasoning, and the short form is that a transcript with one row per model call would bury
 * the work under its own instrumentation, and that these are numbers rather than sentences.
 */
export const projectNarration = (item: RunNarration): LiveFrame | undefined => {
  const base = {
    _tag: "item" as const,
    // This process's publish order, prefixed so it cannot collide with a record id. See
    // `RunNarration.id` for what this is not: it is not a cursor and not resumable.
    id: `activity:${String(item.id)}`,
    origin: "activity" as const,
    sequence: null,
    at: item.entry.at,
    ...subjectIds(item.subject),
  };
  const detail = item.entry.detail;
  switch (detail._tag) {
    case "reply":
    case "thinking":
    case "toolCall":
    case "toolResult":
    case "subagent":
      return projectPart(base, detail, item.subject, item.harnessSessionId);
    case "partial":
      /*
       * A block still being written, with its whole text so far (`run/streamingCoalescer.ts`).
       *
       * The finished block's kind and headline, so a reader that renders it renders it as
       * what it will be; `streaming` and the shared `blockId` are what say it is not that
       * yet. Live only: it is on the bus and nowhere else, and `liveTranscript` sends it only
       * to a client that asked (`live.ts`, "Partial items"). Nothing yet is nothing, as for a
       * finished block.
       */
      return detail.text.trim() === ""
        ? undefined
        : {
            ...base,
            kind: detail.channel === "reply" ? "turn.reply" : "turn.thinking",
            headline: detail.channel === "reply" ? "Reply" : "Thinking",
            body: detail.text,
            tool: null,
            toolName: null,
            input: null,
            output: null,
            callId: null,
            outcome: null,
            ...wireBlockId(item.harnessSessionId, detail),
            streaming: true,
          };
    case "delta":
      // A piece of a block: never on the wire itself. Where it is wanted, the coalescer has
      // already made it a `partial`; anywhere else it is as good as `opaque`.
      return undefined;
    case "taken":
      /*
       * The harness took a steer (A6 U4), or several as one (review 3). Carries the
       * application's ids for the messages and nothing to read: a chat matches it to the
       * messages the operator sent and stops drawing them as queued. Live only — a replay
       * holds the message itself, where the harness put it.
       */
      return {
        ...base,
        kind: "turn.taken",
        headline: "Taken",
        body: "",
        tool: null,
        toolName: null,
        input: null,
        output: null,
        callId: null,
        outcome: null,
        messageIds: [...detail.messageIds],
      };
    case "carried":
      // The turn ended before it wrote anything and its message went on with the next
      // (A6 U6 review 2). The same item a replay draws for two stored messages in a row.
      return carriedItem(base, detail.messageIds);
    case "sent":
      /*
       * A message bit delivered into a worker's session (bug-forge C3, A12 W2): the
       * operator's, the goal chat's, the planner's or a constraint notice (ST3c, item 14),
       * drawn as a message bubble the moment the harness took it. `headline` names the
       * sender — "You", "Goal chat", "Planner" or "Constraints" —
       * and the body is what the bubble shows. Live only: the harness's transcript holds the
       * message, and a replay draws the same bubble from it.
       */
      return {
        ...base,
        kind: "turn.operator",
        headline:
          detail.sender === "operator"
            ? "You"
            : detail.sender === "goal_chat"
              ? "Goal chat"
              : detail.sender === "constraints"
                ? CONSTRAINT_NOTICE_SENDER
                : detail.sender === "facts"
                  ? FACT_NOTICE_SENDER
                  : detail.sender === "scope"
                    ? PERMISSION_NOTICE_SENDER
                    : "Planner",
        body: truncateNarration(detail.text),
        tool: null,
        toolName: null,
        input: null,
        output: null,
        callId: null,
        outcome: null,
        messageIds: [detail.messageId],
      };
    case "marker":
      // Words the harness wrote in the user's place (A6 U6 review 3): the item a replay
      // draws for the stored entry (`projectReplay`'s `note`), so a Stop shows where it
      // landed watched as it does reloaded.
      return markerItem(base, detail.marker, detail.text);
    case "error":
      // The item a replay draws for an entry's `error` (`projectReplay`), so a turn that
      // failed reads the same watched and reloaded: the harness's sentence, as its own.
      return errorItem(base, detail.message, detail.processExit);
    case "usage":
      /*
       * One model call's measurement, as its own frame.
       *
       * The attribution is the item base's, so a page with two agents on it can tell the
       * round's meter from the goal's. `undefined` is not reachable from here: a `usage`
       * entry that could not be attributed to a call was never produced — both clients drop
       * it rather than inventing an id.
       */
      return {
        _tag: "usage",
        callId: detail.callId,
        promptTokens: detail.promptTokens,
        // `null` on the wire where the harness has not stated it, which is what keeps
        // "unknown" from arriving as a zero somebody adds up. See `live.ts`.
        outputTokens: detail.outputTokens ?? null,
        contextLimit: detail.contextLimit ?? null,
        compactionAt: detail.compactionAt ?? null,
        model: detail.model ?? null,
        attemptId: base.attemptId,
        roundId: base.roundId,
        goalId: base.goalId,
        ...(base.goalSessionId === undefined || base.goalSessionId === null
          ? {}
          : { goalSessionId: base.goalSessionId }),
        importId: base.importId,
        at: base.at,
      };
    case "connection":
      // The driver's connection to the harness broke or came back (U13 review 5): a frame
      // about the session, not a row in it (`LiveConnection`).
      return {
        _tag: "connection",
        state: detail.state,
        detail: detail.reason,
        attemptId: base.attemptId,
        roundId: base.roundId,
        goalId: base.goalId,
        ...(base.goalSessionId === undefined || base.goalSessionId === null
          ? {}
          : { goalSessionId: base.goalSessionId }),
        importId: base.importId,
        at: base.at,
      };
    case "retry":
      // The provider refused a call and the harness will ask again: a passing status
      // about the session (`LiveRetry`), not a row in it.
      return {
        _tag: "retry",
        attempt: detail.attempt,
        maxRetries: detail.maxRetries,
        delayMs: Math.max(0, Math.round(detail.delayMs)),
        status: detail.status,
        error: detail.error,
        attemptId: base.attemptId,
        roundId: base.roundId,
        goalId: base.goalId,
        importId: base.importId,
        at: base.at,
      };
    case "question":
      // The agent is waiting on the operator (A7-Q): a frame about the session, not a row
      // in it. The tool call that asked is its own `tool.call` item, as any call is.
      return {
        _tag: "question",
        questionId: detail.question.questionId,
        question: pendingQuestionView({
          question: detail.question,
          harnessSessionId: item.harnessSessionId,
          subject: subjectIds(item.subject),
          answerability: "live",
        }),
        settled: null,
        ...subjectIds(item.subject),
        at: base.at,
      };
    case "questionSettled":
      return {
        _tag: "question",
        questionId: detail.questionId,
        question: null,
        settled: detail.settled,
        ...subjectIds(item.subject),
        at: base.at,
      };
    case "opaque":
      return undefined;
  }
};

/**
 * The {@link LiveTurnEnded} frame for an entry that ends a turn — the one entry that carries
 * a terminal `outcome` (`HarnessNarration.outcome`) — or `undefined` for any other.
 */
export const turnEndedFrame = (item: RunNarration): LiveFrame | undefined =>
  item.entry.outcome === undefined
    ? undefined
    : {
        _tag: "turnEnded",
        ...subjectIds(item.subject),
        at: item.entry.at,
      };

/* ── The stream ──────────────────────────────────────────────────────────────── */

/** What the record reader carries between pages. */
interface ReadState {
  /** The last sequence handed to the stream. The next read is strictly after it. */
  readonly cursor: number;
  /** When a {@link LiveCursor} was last sent, so the heartbeat is one timer and not two. */
  readonly announcedAt: number;
  /**
   * Whether the client has already been told it is caught up at this cursor.
   *
   * Carried rather than recomputed, because "caught up" is announced from two places and
   * must be announced *promptly* from both. A page shorter than the limit proves it; an
   * empty read proves it too, and is the only proof available when a catch-up happened to
   * end on an exact page boundary. Without this flag that case waited a whole heartbeat to
   * be told — a client that had been sent everything sat showing "catching up" for twenty
   * seconds.
   */
  readonly caughtUp: boolean;
}

/** What {@link liveTranscript} needs. Narrow on purpose: every part is substitutable. */
export interface LiveTranscriptInput {
  readonly targetId: string;
  /**
   * The ordered read, exactly as `ObservationStore.eventsAfter` gives it.
   *
   * A function rather than the store itself, because this module has no business holding a
   * database handle: the route borrows one from the per-target resolver for the length of
   * the connection and passes the one method this needs. It also means the ordering claim
   * can be tested against a scripted reader *and* against a real file, which are two
   * different things worth checking.
   */
  readonly events: (
    after: number,
    limit: number,
  ) => Effect.Effect<readonly RecordedEvent[]>;
  /**
   * The highest sequence the **event log** has assigned, for the opening frame and the
   * replay budget.
   *
   * `ObservationStore.currentEventSequence`, not `currentSequence` — that one is the
   * observations' own counter and the two advance at different rates. Reading the wrong one
   * is a mistake with no symptom until a target has observations and a watcher is told the
   * record ends somewhere it does not.
   */
  readonly latestSequence: Effect.Effect<number>;
  readonly narrations: RunNarrations["Service"];
  /** Where to resume. Absent means {@link LIVE_REPLAY_BUDGET} back from the end. */
  readonly cursor?: number | undefined;
  /**
   * Send partial items (`streaming: true`) of blocks still being written. Off unless the
   * client asked: `live.ts`, "Partial items", says why a tab that did not ask gets none.
   */
  readonly partials?: boolean | undefined;
  /** Overridable so a test does not wait a real second. */
  readonly sweep?: Duration.Input | undefined;
  readonly heartbeat?: Duration.Input | undefined;
  readonly page?: number | undefined;
  readonly replayBudget?: number | undefined;
}

/**
 * One target's live transcript as a stream of frames.
 *
 * The opening frame first, then the record channel and the activity channel merged. The
 * merge is concurrent, so a reader sleeping out a sweep interval on the record side does
 * not hold up narration — and conversely a burst of narration does not delay the next
 * ordered read.
 *
 * **Record items keep their order through the merge**, because they are produced by one
 * pull on one stream in ascending sequence: `Stream.merge` interleaves the two sources but
 * never reorders within one of them. Activity items land wherever they land, which is why
 * they carry no sequence to be wrong about.
 *
 * The error channel is `never`. Every failure the read can produce is a defect here: by the
 * time this is called the route has already opened the target through the resolver, so a
 * `DatabaseError` from `SELECT … FROM events` is this server being broken, which is not a
 * state an operator can act on from a transcript. The caller dies rather than sending a
 * frame that claims the run is over.
 */
export const liveTranscript = (
  input: LiveTranscriptInput,
): Stream.Stream<LiveFrame> => {
  const page = input.page ?? LIVE_PAGE;
  const budget = input.replayBudget ?? LIVE_REPLAY_BUDGET;
  const sweep = input.sweep ?? LIVE_SWEEP;
  const heartbeat = input.heartbeat ?? LIVE_HEARTBEAT;
  const partials = input.partials === true;

  const activity = input.narrations
    .subscribe({ targetId: input.targetId })
    .pipe(
      Stream.map((item: RunNarration): readonly LiveFrame[] => {
        const projected = projectNarration(item);
        const shown =
          projected === undefined ||
          (!partials &&
            projected._tag === "item" &&
            projected.streaming === true)
            ? []
            : [projected];
        // The turn's end, after whatever its entry drew: see `LiveTurnEnded`.
        const ended = turnEndedFrame(item);
        return ended === undefined ? shown : [...shown, ended];
      }),
      Stream.flattenIterable,
    );

  return Stream.unwrap(
    Effect.gen(function* () {
      const latest = yield* input.latestSequence;
      const now = yield* Clock.currentTimeMillis;
      // A client's cursor is honoured as given, clamped only against nonsense: a negative
      // or fractional value can ask for more history than exists, which reads from the
      // start, and refusing it would turn a harmless query string into a dead screen.
      const asked =
        input.cursor === undefined
          ? undefined
          : Math.max(0, Math.trunc(input.cursor));
      const from = asked ?? Math.max(0, latest - budget);
      const opened: LiveOpened = {
        _tag: "opened",
        targetId: input.targetId,
        from,
        latest,
        // Only a budgeted start skips anything. A client that passed a cursor is being
        // answered from exactly where it asked, so nothing was withheld from it.
        skipped: asked === undefined ? from : 0,
        at: now,
      };

      /** What one page of the record read answers with: frames, and where to read next. */
      type Page = readonly [readonly LiveFrame[], Option.Option<ReadState>];

      const records: Stream.Stream<LiveFrame> = Stream.paginate(
        { cursor: from, announcedAt: 0, caughtUp: false } satisfies ReadState,
        (state: ReadState) =>
          Effect.gen(function* () {
            const rows = yield* input.events(state.cursor, page);
            const at = yield* Clock.currentTimeMillis;
            const last = rows[rows.length - 1];
            if (last !== undefined) {
              // A full page means there is very likely more behind it, so the next pull
              // reads again immediately rather than sleeping. Saying `caughtUp` here would
              // make a long catch-up look finished while it was still arriving — and the
              // empty read that follows says so a moment later, which is the right
              // direction to be wrong in.
              const drained = rows.length < page;
              const cursor: LiveCursor = {
                _tag: "cursor",
                sequence: last.sequence,
                caughtUp: drained,
                at,
              };
              return [
                [...rows.map(projectEvent), cursor],
                Option.some({
                  cursor: last.sequence,
                  announcedAt: at,
                  caughtUp: drained,
                }),
              ] satisfies Page;
            }
            /**
             * Nothing new, so this reader is caught up — and says so **at once** if it has
             * not said so already.
             *
             * `state.caughtUp` is what makes that prompt rather than heartbeat-paced, and it
             * covers both cases that reach here: a stream opened against a quiet target,
             * and a catch-up that ended on an exact page boundary and so could not be
             * proved drained by a short page.
             *
             * Once it has been said, every empty read sleeps first and announces only when
             * a heartbeat is due — so an idle connection costs one `SELECT` per sweep and
             * one frame per heartbeat, and not one frame per sweep.
             */
            if (!state.caughtUp) {
              return [
                [
                  {
                    _tag: "cursor",
                    sequence: state.cursor,
                    caughtUp: true,
                    at,
                  } satisfies LiveCursor,
                ],
                Option.some({ ...state, announcedAt: at, caughtUp: true }),
              ] satisfies Page;
            }
            yield* Effect.sleep(sweep);
            const settled = yield* Clock.currentTimeMillis;
            if (settled - state.announcedAt >= Duration.toMillis(heartbeat)) {
              return [
                [
                  {
                    _tag: "cursor",
                    sequence: state.cursor,
                    caughtUp: true,
                    at: settled,
                  } satisfies LiveCursor,
                ],
                Option.some({ ...state, announcedAt: settled }),
              ] satisfies Page;
            }
            return [[], Option.some(state)] satisfies Page;
          }),
      );

      return Stream.concat(
        Stream.succeed<LiveFrame>(opened),
        Stream.merge(records, activity),
      );
    }),
  );
};
